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
import type { Component } from "@caupulican/pi-tui";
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
import { stripAnsi } from "../../utils/ansi.ts";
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
	showSelector(create: (done: () => void) => { component: Component; focus: Component }): void;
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

function accountRequestOptions(auth: UsageResetAuth): OpenAICodexAccountRequestOptions {
	return {
		accessToken: auth.accessToken,
		baseUrl: auth.baseUrl,
		credentialHeaders: auth.credentialHeaders,
		signal: AbortSignal.timeout(ACCOUNT_REQUEST_TIMEOUT_MS),
	};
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
	host.showSelector((done) => {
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

	host.showStatus(text.checking);
	try {
		const accessToken = await host.modelRegistry.getApiKeyForProvider(model.provider);
		if (!accessToken) throw new Error(text.credentialsUnavailable);
		const auth = {
			accessToken,
			baseUrl: model.baseUrl,
			credentialHeaders: openAICodexCredentialHeaders(host.modelRegistry, accessToken),
		};
		const summary = await client.list(accountRequestOptions(auth));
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

function showResetCreditPicker(
	host: UsageCommandHost,
	client: OpenAICodexUsageResetClient,
	auth: UsageResetAuth,
	availableCount: number,
	options: ResetCreditOption[],
): void {
	const text = interfaceText().reports.usageMenu;
	host.showSelector((done) => {
		const selector = new UsageActionSelectorComponent({
			title: text.pickerTitle,
			subtitle: text.pickerSubtitle(availableCount),
			items: [
				...options.map((option) => ({ value: option.value, label: option.title, description: option.detail })),
				{ value: "cancel", label: text.cancel, description: text.keepWindows },
			],
			onSelect: (value) => {
				if (value === "cancel") {
					done();
					return;
				}
				const option = options.find((candidate) => candidate.value === value);
				if (!option) return;
				done();
				showResetConfirmation(host, client, auth, availableCount, options, option);
			},
			onCancel: done,
		});
		return { component: selector, focus: selector };
	});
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
	const redeemRequestId = randomUUID();
	host.showSelector((done) => {
		const selector = new UsageActionSelectorComponent({
			title: text.confirmTitle,
			subtitle: text.confirmSubtitle(option.title, option.detail),
			items: [
				{ value: "confirm", label: text.confirmYes, description: option.description },
				{ value: "cancel", label: text.confirmNo, description: text.chooseAnother },
			],
			initialSelectedIndex: 1,
			onSelect: (value) => {
				done();
				if (value === "confirm") {
					void consumeResetCredit(host, client, auth, option, redeemRequestId);
				} else {
					showResetCreditPicker(host, client, auth, availableCount, options);
				}
			},
			onCancel: done,
		});
		return { component: selector, focus: selector };
	});
}

async function consumeResetCredit(
	host: UsageCommandHost,
	client: OpenAICodexUsageResetClient,
	auth: UsageResetAuth,
	option: ResetCreditOption,
	redeemRequestId: string,
): Promise<void> {
	const text = interfaceText().reports.usageMenu;
	host.showStatus(text.resetting);
	try {
		const result = await client.consume(accountRequestOptions(auth), redeemRequestId, option.creditId);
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
		showResetRetry(host, client, auth, option, redeemRequestId);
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
	host.showSelector((done) => {
		const selector = new UsageActionSelectorComponent({
			title: text.retryTitle,
			subtitle: text.retrySubtitle,
			items: [
				{ value: "retry", label: text.retryYes, description: text.retryYesDescription },
				{ value: "cancel", label: text.cancel, description: text.retryNoDescription },
			],
			initialSelectedIndex: 1,
			onSelect: (value) => {
				done();
				if (value === "retry") void consumeResetCredit(host, client, auth, option, redeemRequestId);
			},
			onCancel: done,
		});
		return { component: selector, focus: selector };
	});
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
