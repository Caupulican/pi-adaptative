import { randomUUID } from "node:crypto";
import type {
	Api,
	Model,
	OpenAICodexAccountRequestOptions,
	OpenAICodexConsumeRateLimitResetResult,
	OpenAICodexRateLimitResetCredit,
	OpenAICodexRateLimitResetCredits,
} from "@caupulican/pi-ai";
import { consumeOpenAICodexRateLimitResetCredit, listOpenAICodexRateLimitResetCredits } from "@caupulican/pi-ai";
import type { Component, TUI } from "@caupulican/pi-tui";
import type { AgentSessionEvent } from "../../core/agent-session-contracts.ts";
import type { SessionCostSummary, SessionTaskAndModelSummary } from "../../core/cost/cost-summary.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { effectiveAccountKey } from "../../core/provider-admission/account-key.ts";
import type { AccountUsageMonitor } from "../../core/provider-admission/account-usage-monitor.ts";
import type { ProviderLoadView } from "../../core/provider-admission/load-view.ts";
import {
	type AuthenticatedAccount,
	buildUsageOverview,
	listAuthenticatedAccounts,
	OPENAI_CODEX_PROVIDER,
	openAICodexCredentialHeaders,
	type UsageOverview,
	type UsageOverviewRegistry,
} from "../../core/provider-admission/usage-overview.ts";
import { isForegroundTurnLive } from "../../kernel/slash-commands.ts";
import { theme } from "../../presentation/theme-model.ts";
import { stripAnsi } from "../../utils/ansi.ts";
import { BorderedLoader } from "./components/bordered-loader.ts";
import { UsageActionSelectorComponent } from "./components/usage-action-selector.ts";
import { UsageDashboardComponent } from "./components/usage-dashboard.ts";

const ACCOUNT_REQUEST_TIMEOUT_MS = 15_000;

type UsageSessionModelRegistry = UsageOverviewRegistry & {
	subscribeRefresh?(listener: () => void): () => void;
	readonly authStorage: UsageOverviewRegistry["authStorage"] & {
		onDidChange?(listener: (provider?: string) => void): () => void;
	};
	isUsingOAuth(model: Model<Api>): boolean;
	isUsingSubscription(model: Model<Api>): boolean;
};

export interface UsageCommandHost {
	readonly modelRegistry: UsageSessionModelRegistry;
	readonly session: {
		readonly sessionId?: string;
		readonly isStreaming?: boolean;
		readonly isCompacting?: boolean;
		readonly isRetrying?: boolean;
		getForegroundActivity?(): { epoch?: number };
		subscribe?(listener: (event: AgentSessionEvent) => void): () => void;
		readonly model: Model<Api> | undefined;
		/** A redeemed reset: the provider's recorded limits no longer hold, so it is routed to again. */
		noteSubscriptionUsageReset(provider: string): void;
		getCostSummary(): Pick<
			SessionCostSummary,
			| "currentCost"
			| "subagentCost"
			| "subagentReports"
			| "historySummaryCost"
			| "historySummaryReports"
			| "todayCost"
			| "todayPending"
			| "todaySubagentCost"
			| "todayHistorySummaryCost"
		>;
		getSessionStats(): { tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } };
		getContextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
		getSelfCompactionView?(): { cachedTokens: number | null };
		getProviderLoadView(): ProviderLoadView;
		getTaskAndModelMetrics?(): SessionTaskAndModelSummary;
	};
	readonly usageMonitor: AccountUsageMonitor;
	readonly ui?: TUI;
	showSelector(
		create: (done: () => void) => { component: Component; focus: Component; onSuperseded?: () => void },
	): void;
	showStatus(message: string): void;
	showError(message: string): void;
	requestRender(): void;
	terminalRows(): number;
}

export const USAGE_COMMAND_USAGE = "/usage · /usage reset";

export interface OpenAICodexUsageResetClient {
	list(options: OpenAICodexAccountRequestOptions): Promise<OpenAICodexRateLimitResetCredits>;
	consume(
		options: OpenAICodexAccountRequestOptions,
		redeemRequestId: string,
		creditId?: string,
	): Promise<OpenAICodexConsumeRateLimitResetResult>;
}

type UsageResetAuth = {
	accessToken: string;
	baseUrl?: string;
	credentialHeaders: Record<string, string> | undefined;
};

type ResetCreditOption = {
	value: string;
	creditId?: string;
	title: string;
	detail: string;
	description: string;
};

const DEFAULT_RESET_CLIENT: OpenAICodexUsageResetClient = {
	list: listOpenAICodexRateLimitResetCredits,
	consume: consumeOpenAICodexRateLimitResetCredit,
};

/** The interface language's date and time form, for a moment the owner reads on screen. */
function localeDateTime(at: string): string {
	return interfaceText().reports.formats.dateTime(at);
}

function formatError(error: unknown): string {
	return normalizedCopy(
		error instanceof Error ? error.message : String(error),
		interfaceText().reports.usageMenu.unknownError,
		2_000,
	);
}

function accountRequestOptions(auth: UsageResetAuth, signal?: AbortSignal): OpenAICodexAccountRequestOptions {
	const timeoutSignal = AbortSignal.timeout(ACCOUNT_REQUEST_TIMEOUT_MS);
	return {
		accessToken: auth.accessToken,
		baseUrl: auth.baseUrl,
		credentialHeaders: auth.credentialHeaders,
		signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
	};
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}

type ResetLoaderResult<T> =
	| { cancelled: true; dismissed: boolean; superseded: boolean }
	| { cancelled: false; dismissed: boolean; superseded: boolean; value: T };

const pendingResetRedemptions = new WeakMap<object, Map<string, string>>();

function redemptionKey(option: ResetCreditOption): string {
	return option.creditId ?? option.value;
}

function getPendingRedemptionId(host: UsageCommandHost, option: ResetCreditOption): string | undefined {
	const key = redemptionKey(option);
	return pendingResetRedemptions.get(host.session)?.get(key) ?? pendingResetRedemptions.get(host)?.get(key);
}

function setPendingRedemptionId(host: UsageCommandHost, option: ResetCreditOption, id: string): void {
	const key = redemptionKey(option);
	for (const owner of [host.session, host] as const) {
		let store = pendingResetRedemptions.get(owner);
		if (!store) {
			store = new Map();
			pendingResetRedemptions.set(owner, store);
		}
		store.set(key, id);
	}
}

function clearPendingRedemptionId(host: UsageCommandHost, option: ResetCreditOption): void {
	const key = redemptionKey(option);
	pendingResetRedemptions.get(host.session)?.delete(key);
	pendingResetRedemptions.get(host)?.delete(key);
}

function isUsageForegroundLive(host: UsageCommandHost): boolean {
	return isForegroundTurnLive({
		isStreaming: host.session.isStreaming === true,
		isCompacting: host.session.isCompacting === true,
		isRetrying: host.session.isRetrying === true,
		getForegroundActivity: host.session.getForegroundActivity
			? () => host.session.getForegroundActivity!()
			: undefined,
	});
}

function mountUsageOverlay(
	host: UsageCommandHost,
	create: (done: () => void) => { component: Component; focus: Component; onSuperseded?: () => void },
): void {
	if (!host.ui || !isUsageForegroundLive(host)) {
		host.showSelector(create);
		return;
	}
	const ui = host.ui;
	let handle: ReturnType<TUI["showOverlay"]> | undefined;
	let settled = false;
	let onSuperseded: (() => void) | undefined;
	const done = () => {
		if (settled) return;
		settled = true;
		handle?.hide();
	};
	const mounted = create(done);
	onSuperseded = mounted.onSuperseded;
	handle = ui.showOverlay(mounted.component, {
		anchor: "center",
		width: Math.min(96, Math.max(40, ui.terminal.columns - 8)),
		minWidth: 40,
		maxHeight: "85%",
		onRemove: () => {
			const superseded = !settled;
			settled = true;
			try {
				(mounted.component as Component & { dispose?: () => void }).dispose?.();
			} catch {
				// A cleanup failure cannot prevent settlement.
			}
			if (superseded) onSuperseded?.();
		},
	});
}

async function runWithResetLoader<T>(
	host: UsageCommandHost,
	message: string,
	work: (signal?: AbortSignal) => Promise<T>,
	options?: { abortOnDismiss?: boolean },
): Promise<ResetLoaderResult<T>> {
	const abortOnDismiss = options?.abortOnDismiss !== false;
	if (!host.ui) {
		host.showStatus(message);
		return { cancelled: false, dismissed: false, superseded: false, value: await work() };
	}
	const ui = host.ui;
	let closeLoader = () => {};
	let signal: AbortSignal | undefined;
	let cancelled = false;
	let dismissed = false;
	let superseded = false;
	const lookupAbort = abortOnDismiss ? new AbortController() : undefined;
	mountUsageOverlay(host, (done) => {
		const loader = new BorderedLoader(ui, theme, message, { cancellable: true });
		signal = lookupAbort ? AbortSignal.any([loader.signal, lookupAbort.signal]) : undefined;
		closeLoader = () => {
			loader.dispose();
			done();
		};
		loader.onAbort = () => {
			dismissed = true;
			if (abortOnDismiss) {
				cancelled = true;
				lookupAbort?.abort();
			}
			loader.dispose();
			done();
		};
		return {
			component: loader,
			focus: loader,
			onSuperseded: () => {
				superseded = true;
				if (abortOnDismiss) {
					cancelled = true;
					lookupAbort?.abort();
				}
				loader.dispose();
			},
		};
	});
	try {
		const value = await work(signal);
		if (abortOnDismiss && (cancelled || superseded || signal?.aborted)) {
			return { cancelled: true, dismissed, superseded };
		}
		return { cancelled: false, dismissed, superseded, value };
	} catch (error) {
		if (abortOnDismiss && (cancelled || superseded || signal?.aborted || isAbortError(error))) {
			return { cancelled: true, dismissed, superseded };
		}
		throw error;
	} finally {
		if (!dismissed && !superseded) closeLoader();
	}
}

function normalizedCopy(value: string | undefined, fallback: string, maxChars = 500): string {
	const normalized = value
		? stripAnsi(value)
				.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, maxChars)
		: undefined;
	return normalized || fallback;
}

function expirationDetail(expiresAt: string | undefined): string {
	const text = interfaceText().reports.usageMenu;
	if (!expiresAt) return text.doesNotExpire;
	const date = new Date(expiresAt);
	if (Number.isNaN(date.getTime())) return text.expirationUnavailable;
	return text.expires(localeDateTime(expiresAt));
}

export function resetCreditOptions(summary: OpenAICodexRateLimitResetCredits): ResetCreditOption[] {
	const text = interfaceText().reports.usageMenu;
	const available = summary.credits
		.filter((credit) => credit.status === "available" && credit.resetType === "codex_rate_limits")
		.sort((left, right) => {
			const leftTime = left.expiresAt ? Date.parse(left.expiresAt) : Number.POSITIVE_INFINITY;
			const rightTime = right.expiresAt ? Date.parse(right.expiresAt) : Number.POSITIVE_INFINITY;
			return (
				(Number.isNaN(leftTime) ? Number.POSITIVE_INFINITY : leftTime) -
				(Number.isNaN(rightTime) ? Number.POSITIVE_INFINITY : rightTime)
			);
		})
		.slice(0, summary.availableCount);

	if (summary.availableCount > 0 && available.length === 0) {
		return [
			{
				value: "credit:automatic",
				title: text.fullReset,
				detail: text.backendSelected,
				description: text.resetDescription,
			},
		];
	}

	return available.map((credit: OpenAICodexRateLimitResetCredit, index) => ({
		value: `credit:${index}`,
		creditId: credit.id,
		title: normalizedCopy(credit.title, text.fullReset, 120),
		detail: expirationDetail(credit.expiresAt),
		description: normalizedCopy(credit.description, text.resetDescription),
	}));
}

/**
 * The owner's OpenAI Codex subscription lane, whatever model the session runs: resets belong to the
 * ChatGPT account, which routing, workers or the session may be using.
 */
function codexSubscriptionModel(host: UsageCommandHost): Model<Api> | undefined {
	const registry = host.modelRegistry;
	return registry.getAll().find((model) => model.provider === "openai-codex" && registry.isUsingOAuth(model));
}

function canRedeemReset(account: AuthenticatedAccount): boolean {
	return account.provider === OPENAI_CODEX_PROVIDER && (account.auth === "subscription" || account.auth === "oauth");
}

function buildOverview(host: UsageCommandHost, accounts: readonly AuthenticatedAccount[]): UsageOverview {
	const session = host.session;
	const registry = host.modelRegistry;
	const model = session.model;
	const context = session.getContextUsage();
	const cachedTokens = session.getSelfCompactionView?.()?.cachedTokens ?? null;
	return buildUsageOverview({
		now: Date.now(),
		cost: session.getCostSummary(),
		tokens: session.getSessionStats().tokens,
		...(context ? { context: { ...context, cachedTokens } } : {}),
		subscription: model ? registry.isUsingSubscription(model) : false,
		taskMetrics: session.getTaskAndModelMetrics?.(),
		load: session.getProviderLoadView(),
		accounts: [...accounts],
		fetchState: (account) => host.usageMonitor.state(account, registry),
		canRedeemReset,
		...(model ? { activeProvider: model.provider } : {}),
	});
}

function openUsageDashboard(host: UsageCommandHost, client: OpenAICodexUsageResetClient): void {
	const registry = host.modelRegistry;
	const currentAccountKey = (provider: string) => effectiveAccountKey(registry.authStorage, provider, registry);
	mountUsageOverlay(host, (done) => {
		let open = true;
		const session = host.session;
		const sessionId = session.sessionId;
		let refreshGeneration = 0;
		const subscriptions: Array<(() => void) | undefined> = [];
		const dispose = () => {
			open = false;
			for (const unsubscribe of subscriptions.splice(0)) unsubscribe?.();
		};
		const isCurrent = () => {
			if (!open) return false;
			if (host.modelRegistry === registry && host.session === session && session.sessionId === sessionId)
				return true;
			dispose();
			return false;
		};
		const initialAccounts = listAuthenticatedAccounts(registry);
		const close = () => {
			dispose();
			done();
		};
		const update = (accounts = listAuthenticatedAccounts(registry)) => {
			dashboard.update(buildOverview(host, accounts), accounts.some(canRedeemReset));
			host.requestRender();
		};
		const refresh = (force: boolean) => {
			if (!isCurrent()) return;
			const generation = ++refreshGeneration;
			const accounts = listAuthenticatedAccounts(registry, (_provider, key) =>
				host.usageMonitor.canRefresh(key, force),
			);
			const running = host.usageMonitor.refresh(accounts, registry, { force, currentAccountKey });
			if (generation === refreshGeneration && isCurrent()) update(accounts);
			const settled = () => {
				if (generation === refreshGeneration && isCurrent()) update();
			};
			void running.then(settled, settled);
		};
		const dashboard = new UsageDashboardComponent({
			onDispose: dispose,
			overview: buildOverview(host, initialAccounts),
			canRedeemReset: initialAccounts.some(canRedeemReset),
			maxRows: () => host.terminalRows(),
			requestRender: () => host.requestRender(),
			onAction: (action) => {
				if (!isCurrent()) return;
				if (action === "refresh") {
					refresh(true);
					return;
				}
				close();
				if (action === "reset") void loadResetCredits(host, client);
			},
		});
		subscriptions.push(
			session.subscribe?.((event) => {
				if (event.type === "usage_updated" && isCurrent()) update();
			}),
			registry.subscribeRefresh?.(() => refresh(false)),
			registry.authStorage.onDidChange?.(() => refresh(false)),
		);
		refresh(false);
		return { component: dashboard, focus: dashboard };
	});
}

async function loadResetCredits(host: UsageCommandHost, client: OpenAICodexUsageResetClient): Promise<void> {
	const text = interfaceText().reports.usageMenu;
	const model = codexSubscriptionModel(host);
	if (!model) {
		host.showError(text.needsLogin);
		return;
	}

	try {
		const loaded = await runWithResetLoader(host, text.checking, async (signal) => {
			const accessToken = await host.modelRegistry.getApiKeyForProvider(model.provider);
			if (!accessToken) throw new Error(text.credentialsUnavailable);
			const auth = {
				accessToken,
				baseUrl: model.baseUrl,
				credentialHeaders: openAICodexCredentialHeaders(host.modelRegistry, accessToken),
			};
			const summary = await client.list(accountRequestOptions(auth, signal));
			return { auth, summary };
		});
		if (loaded.cancelled || loaded.dismissed || loaded.superseded) return;
		const { auth, summary } = loaded.value;
		const options = resetCreditOptions(summary);
		if (summary.availableCount === 0 || options.length === 0) {
			host.showStatus(text.noneAvailable);
			return;
		}
		showResetCreditPicker(host, client, auth, summary.availableCount, options);
	} catch (error) {
		host.showError(text.loadFailed(formatError(error)));
	}
}

function mountResetActionSelector(
	host: UsageCommandHost,
	build: (
		isCurrent: () => boolean,
		close: () => void,
	) => {
		title: string;
		subtitle?: string;
		items: Array<{ value: string; label: string; description?: string }>;
		initialSelectedIndex?: number;
		onSelect: (value: string) => void;
	},
): void {
	mountUsageOverlay(host, (done) => {
		let current = true;
		const close = () => {
			if (!current) return false;
			current = false;
			done();
			return true;
		};
		const spec = build(() => current, close);
		const selector = new UsageActionSelectorComponent({
			title: spec.title,
			subtitle: spec.subtitle,
			items: spec.items,
			initialSelectedIndex: spec.initialSelectedIndex,
			onSelect: (value) => {
				if (!current) return;
				spec.onSelect(value);
			},
			onCancel: () => {
				close();
			},
		});
		return {
			component: selector,
			focus: selector,
			onSuperseded: () => {
				current = false;
			},
		};
	});
}

function showResetCreditPicker(
	host: UsageCommandHost,
	client: OpenAICodexUsageResetClient,
	auth: UsageResetAuth,
	availableCount: number,
	options: ResetCreditOption[],
): void {
	const text = interfaceText().reports.usageMenu;
	mountResetActionSelector(host, (_isCurrent, close) => ({
		title: text.pickerTitle,
		subtitle: text.pickerSubtitle(availableCount),
		items: [
			...options.map((option) => ({ value: option.value, label: option.title, description: option.detail })),
			{ value: "cancel", label: text.cancel, description: text.keepWindows },
		],
		onSelect: (value) => {
			if (value === "cancel") {
				close();
				return;
			}
			const option = options.find((candidate) => candidate.value === value);
			if (!option) return;
			close();
			showResetConfirmation(host, client, auth, availableCount, options, option);
		},
	}));
}

function showResetConfirmation(
	host: UsageCommandHost,
	client: OpenAICodexUsageResetClient,
	auth: UsageResetAuth,
	availableCount: number,
	options: ResetCreditOption[],
	option: ResetCreditOption,
): void {
	const text = interfaceText().reports.usageMenu;
	const redeemRequestId = getPendingRedemptionId(host, option) ?? randomUUID();
	mountResetActionSelector(host, (_isCurrent, close) => ({
		title: text.confirmTitle,
		subtitle: text.confirmSubtitle(option.title, option.detail),
		items: [
			{ value: "confirm", label: text.confirmYes, description: option.description },
			{ value: "cancel", label: text.confirmNo, description: text.chooseAnother },
		],
		initialSelectedIndex: 1,
		onSelect: (value) => {
			close();
			if (value === "confirm") {
				setPendingRedemptionId(host, option, redeemRequestId);
				void consumeResetCredit(host, client, auth, option, redeemRequestId);
			} else {
				showResetCreditPicker(host, client, auth, availableCount, options);
			}
		},
	}));
}

async function consumeResetCredit(
	host: UsageCommandHost,
	client: OpenAICodexUsageResetClient,
	auth: UsageResetAuth,
	option: ResetCreditOption,
	redeemRequestId: string,
): Promise<void> {
	const text = interfaceText().reports.usageMenu;
	setPendingRedemptionId(host, option, redeemRequestId);
	let dismissed = false;
	let superseded = false;
	try {
		// Confirmation commits custody: Escape or supersession dismisses only the loader, never cancelling settlement.
		const run = await runWithResetLoader(
			host,
			text.resetting,
			() => client.consume(accountRequestOptions(auth), redeemRequestId, option.creditId),
			{ abortOnDismiss: false },
		);
		dismissed = run.dismissed;
		superseded = run.superseded;
		if (run.cancelled) return;
		const result = run.value;
		clearPendingRedemptionId(host, option);
		switch (result.outcome) {
			case "reset":
			case "already_redeemed":
				host.session.noteSubscriptionUsageReset("openai-codex");
				await refreshAfterReset(host, client, auth);
				return;
			case "nothing_to_reset":
				host.showStatus(text.nothingToReset);
				return;
			case "no_credit":
				host.showStatus(text.creditGone);
				return;
		}
	} catch (error) {
		host.showError(text.resetFailed(formatError(error)));
		if (!dismissed && !superseded) {
			showResetRetry(host, client, auth, option, redeemRequestId);
		}
	}
}

async function refreshAfterReset(
	host: UsageCommandHost,
	client: OpenAICodexUsageResetClient,
	auth: UsageResetAuth,
): Promise<void> {
	const text = interfaceText().reports.usageMenu;
	try {
		const summary = await client.list(accountRequestOptions(auth));
		host.showStatus(text.afterReset(summary.availableCount));
	} catch {
		host.showStatus(text.afterResetStale);
	}
}

function showResetRetry(
	host: UsageCommandHost,
	client: OpenAICodexUsageResetClient,
	auth: UsageResetAuth,
	option: ResetCreditOption,
	redeemRequestId: string,
): void {
	const text = interfaceText().reports.usageMenu;
	mountResetActionSelector(host, (_isCurrent, close) => ({
		title: text.retryTitle,
		subtitle: text.retrySubtitle,
		items: [
			{ value: "retry", label: text.retryYes, description: text.retryYesDescription },
			{ value: "cancel", label: text.cancel, description: text.retryNoDescription },
		],
		initialSelectedIndex: 1,
		onSelect: (value) => {
			close();
			if (value === "retry") void consumeResetCredit(host, client, auth, option, redeemRequestId);
		},
	}));
}

export function handleUsageMenuCommand(
	host: UsageCommandHost,
	text = "/usage",
	client: OpenAICodexUsageResetClient = DEFAULT_RESET_CLIENT,
): void {
	const args = text.replace(/^\/usage\b/, "").trim();
	if (args === "reset") {
		void loadResetCredits(host, client);
		return;
	}
	if (args.length > 0) {
		host.showError(USAGE_COMMAND_USAGE);
		return;
	}
	openUsageDashboard(host, client);
}
