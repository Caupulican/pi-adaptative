/**
 * `/peer` and `/advisor` slash-command handler: supports direct CLI subcommands (`status`, `auto`, `off`,
 * `clear`, `<provider/model> [effort]`, optional scope prefix/suffix) and an interactive picker UI.
 */

import { type Api, getSupportedThinkingLevels, type Model } from "@caupulican/pi-ai";
import {
	type Component,
	Container,
	type Focusable,
	getKeybindings,
	type Input,
	type SelectItem,
	type SelectList,
	type TUI,
} from "@caupulican/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import { sameReviewModel } from "../../core/expert-routing/independence.ts";
import { formatModelRef } from "../../core/models/model-identity.ts";
import { exactModelReferenceMatches } from "../../core/models/model-resolver.ts";
import type { AdvisorSettings, Settings, SettingsScope } from "../../core/settings/settings-schema.ts";
import type { ThinkingLevel } from "../../kernel/index.ts";
import { isValidThinkingLevel } from "../../kernel/thinking-level.ts";
import { formatAdvisorSummary } from "./components/advisor-settings-submenu.ts";
import { DynamicBorder } from "./components/dynamic-border.ts";
import { createSelectorList, handleSelectorFilterInput } from "./components/selector-list.ts";
import { mountModelSearch, SelectSubmenu, scopeLabel, screenText } from "./components/settings-submenu-primitives.ts";
import { modelPickerOptions } from "./model-picker-options.ts";
import { thinkingLevelOption } from "./thinking-level-descriptions.ts";

const PICKER_AUTO_VALUE = "__peer_picker_auto__";
const PICKER_OFF_VALUE = "__peer_picker_off__";
const PICKER_CLEAR_VALUE = "__peer_picker_clear__";
const EFFORT_AGENT_CHOOSES_VALUE = "__peer_effort_auto__";

const PREFERRED_EFFORT_ORDER: readonly ThinkingLevel[] = [
	"low",
	"medium",
	"high",
	"xhigh",
	"minimal",
	"off",
	"max",
	"ultra",
	"persistent",
];

export interface PeerCommandSettingsSource {
	getAdvisorSettings(): AdvisorSettings & { enabled: boolean; error?: string };
	getAdvisorSettingsScope(): SettingsScope | undefined;
	setAdvisorSettings(settings: AdvisorSettings, scope?: SettingsScope): void;
	clearAdvisorSettings(scope?: SettingsScope): void;
	getGlobalSettings(): Settings;
	getProjectSettings(): Settings;
	getDirectoryResourceProfileSettings(): Settings;
}

export interface PeerCommandHost {
	readonly session: AgentSession;
	readonly settingsManager: PeerCommandSettingsSource;
	readonly ui: TUI;
	showSelector(
		create: (done: () => void) => { component: Component; focus: Component; onSuperseded?: () => void },
	): void;
	showStatus(message: string): void;
	showWarning(message: string): void;
	showError(message: string): void;
}

export function clearAdvisorOverride(
	manager: Pick<PeerCommandSettingsSource, "clearAdvisorSettings" | "getAdvisorSettings" | "getAdvisorSettingsScope">,
	scope: SettingsScope,
	showStatus: (message: string) => void,
) {
	manager.clearAdvisorSettings(scope);
	const effective = manager.getAdvisorSettings();
	const activeAfter = manager.getAdvisorSettingsScope();
	showStatus(
		`Cleared peer override in ${scopeLabel(scope)}. Effective: ${formatAdvisorValue(effective)} (${activeAfter ? scopeLabel(activeAfter) : "default"}).`,
	);
	return effective;
}

function parsePeerScope(token: string): SettingsScope | undefined {
	switch (token.toLowerCase()) {
		case "global":
			return "global";
		case "project":
			return "project";
		case "dir":
		case "directory":
		case "directoryprofile":
			return "directoryProfile";
		default:
			return undefined;
	}
}

function parsePeerCommandArgs(argsText: string): { scope?: SettingsScope; actionTokens: string[] } {
	const stripped = argsText.trim().replace(/^\/(?:peer|advisor)(?:\s+|$)/i, "");
	const tokens = stripped.split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { actionTokens: [] };

	const firstScope = parsePeerScope(tokens[0]!);
	if (firstScope) {
		return { scope: firstScope, actionTokens: tokens.slice(1) };
	}

	if (tokens.length > 1) {
		const lastScope = parsePeerScope(tokens[tokens.length - 1]!);
		if (lastScope) {
			return { scope: lastScope, actionTokens: tokens.slice(0, -1) };
		}
	}

	return { actionTokens: tokens };
}

function formatAdvisorValue(settings: AdvisorSettings | undefined): string {
	if (!settings) return "(unset)";
	return formatAdvisorSummary(settings);
}

function readScopeOverrides(
	settingsManager: PeerCommandSettingsSource,
): { scope: SettingsScope; settings: AdvisorSettings }[] {
	const layers: Array<{ scope: SettingsScope; raw: Settings }> = [
		{ scope: "global", raw: settingsManager.getGlobalSettings() },
		{ scope: "project", raw: settingsManager.getProjectSettings() },
		{ scope: "directoryProfile", raw: settingsManager.getDirectoryResourceProfileSettings() },
	];
	return layers.flatMap(({ scope, raw }) => (raw.advisor ? [{ scope, settings: raw.advisor }] : []));
}

function findProviderLimit(host: Pick<PeerCommandHost, "session">, provider: string) {
	const now = Date.now();
	return host.session
		.getProviderLoadView()
		.limits.find(
			(limit) =>
				(limit.provider === provider || limit.provider.startsWith(`${provider}#`)) && limit.limitedUntil > now,
		);
}

export function reportLiveConfiguration(
	host: Pick<PeerCommandHost, "session" | "showWarning" | "showStatus"> & {
		settingsManager: Pick<PeerCommandSettingsSource, "getAdvisorSettings" | "getAdvisorSettingsScope">;
	},
	targetScope: SettingsScope,
	selectedModel?: Model<Api>,
) {
	const text = screenText();
	const activeScope = host.settingsManager.getAdvisorSettingsScope();
	const effective = host.settingsManager.getAdvisorSettings();
	if (effective.error) {
		host.showWarning(text.statuses.peerError(effective.error));
		return effective;
	}

	const selection =
		effective.enabled === false
			? text.statuses.peerSelectionDisabled
			: text.statuses.peerSelection(
					effective.model ?? text.values.agentChoosesLower,
					effective.thinkingLevel ?? text.values.agentChoosesEffort,
				);

	if (activeScope && activeScope !== targetScope) {
		host.showWarning(text.statuses.peerOtherScope(scopeLabel(targetScope), scopeLabel(activeScope), selection));
		return effective;
	}

	if (effective.enabled === false) {
		host.showStatus(`${text.statuses.peerDisabled} (${scopeLabel(targetScope)})`);
		return effective;
	}

	if (selectedModel) {
		const canonicalRef = formatModelRef(selectedModel);
		if (!host.session.modelRegistry.hasConfiguredAuth(selectedModel)) {
			host.showWarning(
				`Peer ${canonicalRef} saved to ${scopeLabel(targetScope)}, but provider "${selectedModel.provider}" is unauthenticated.`,
			);
			return effective;
		}
		const limit = findProviderLimit(host, selectedModel.provider);
		if (limit) {
			host.showWarning(
				`Peer ${canonicalRef} saved to ${scopeLabel(targetScope)}, but provider "${selectedModel.provider}" is currently rate-limited/exhausted (${limit.reason}${limit.detail ? `: ${limit.detail}` : ""}).`,
			);
			return effective;
		}
	}

	const controller = host.session.getPeerReviewController();
	const options = controller?.options();
	if (!options || options.reason || options.peers.length === 0) {
		const reason =
			options?.reason ??
			(controller
				? "No eligible peer models are currently available (check auth, quota, lead model, or --models scope)."
				: text.statuses.peerToolUnavailable);
		host.showWarning(text.statuses.peerSaved(scopeLabel(targetScope), reason));
		return effective;
	}

	const eligibleHint = effective.model
		? `eligible (${options.peers.length} matching)`
		: `${options.peers.length} eligible peer(s)`;
	const sameLeadModel = Boolean(
		selectedModel && host.session.model && sameReviewModel(selectedModel.id, host.session.model.id),
	);
	host.showStatus(
		`${text.statuses.peerApplied(selection, scopeLabel(targetScope))} [${eligibleHint}]${
			sameLeadModel ? " · same model in a separate reviewer conversation" : ""
		}`,
	);
	return effective;
}

function showPeerStatus(host: PeerCommandHost): void {
	const effective = host.settingsManager.getAdvisorSettings();
	const activeScope = host.settingsManager.getAdvisorSettingsScope();
	const overrides = readScopeOverrides(host.settingsManager);
	const lead = host.session.model;
	const controller = host.session.getPeerReviewController();
	const options = controller?.options();
	const status = controller?.status();

	const lines: string[] = [
		`Peer / Advisor: ${formatAdvisorValue(effective)}`,
		`Active scope: ${activeScope ? scopeLabel(activeScope) : "default (global)"}`,
		`Overrides: ${
			overrides.length > 0
				? overrides.map((entry) => `${scopeLabel(entry.scope)}=${formatAdvisorValue(entry.settings)}`).join(", ")
				: "none"
		}`,
		`Lead model: ${lead ? `${formatModelRef(lead)} (${host.session.thinkingLevel})` : "none"}`,
	];

	if (effective.error) {
		lines.push(`Configuration error: ${effective.error}`);
	}

	if (!controller || !options) {
		lines.push("Eligible peers: unavailable (peer review controller inactive in this session)");
	} else if (options.peers.length === 0) {
		lines.push(
			`Eligible peers: none (${options.reason ?? "no eligible models under current lead/auth/quota/scope"})`,
		);
	} else {
		const preview = options.peers.slice(0, 12).map((peer) => `${peer.ref} [${peer.thinkingLevels.join("/")}]`);
		const remainder = options.peers.length > 12 ? ` (+${options.peers.length - 12} more)` : "";
		lines.push(`Eligible peers (${options.peers.length}): ${preview.join(", ")}${remainder}`);
		const consult = options.consultation;
		lines.push(
			"reason" in consult
				? `Consult unavailable. ${consult.reason}`
				: `Consult uses ${consult.ref} (${consult.thinkingLevel}) with a redacted excerpt of active work. New calls incur usage.`,
		);
	}

	if (status) {
		const words = screenText().statuses;
		const saved = status.reviews.findLast((review) => review.attemptState === "registration_pending");
		if (saved) lines.unshift(words.peerRegistrationPending(saved.reviewId));
		const retained = status.reviews.findLast((review) => review.attemptState === "retained");
		if (retained) lines.unshift(words.peerRetained(retained.reviewId));
		const pending = status.reviews.filter((review) => review.attemptState === "unresolved");
		const attempt = pending.at(-1);
		if (attempt) lines.unshift(words.peerPendingAttempt(pending.length, attempt.reviewId));
		const last = status.reviews.findLast((review) => review.reviewerSession)?.reviewerSession;
		if (last) {
			const persistence = last.persistent ? "persistent" : "in memory";
			lines.push(
				`Last reviewer session: ${last.id} (${persistence}), consultation #${last.consultation}, ${last.historyTurns} prior ${last.historyTurns === 1 ? "exchange" : "exchanges"}, ${last.cacheReadTokens} cache-read tokens`,
			);
		}
		if (status.pendingReviewIds.length)
			lines.push(
				`Delivery reports awaiting action: ${status.pendingReviewIds.length}. Inspect peer status before another review.`,
			);
		for (const issue of status.recoveryErrors ?? []) lines.push(`Review ${issue.reviewId}: ${issue.reason}`);
		const retainedCount = status.retainedReviews?.length ?? status.capacity.retained;
		lines.push(
			`Journal reviews: ${status.reviews.length} (active: ${status.capacity.active}, retained: ${retainedCount})`,
		);
	} else {
		lines.push("Journal reviews: 0");
	}

	host.showStatus(lines.join("\n"));
}

function reasoningLevelsForModel(model: Model<Api>): ThinkingLevel[] {
	const supported = getSupportedThinkingLevels(model);
	return [...supported].sort((a, b) => {
		const aIndex = PREFERRED_EFFORT_ORDER.indexOf(a);
		const bIndex = PREFERRED_EFFORT_ORDER.indexOf(b);
		return (aIndex === -1 ? 99 : aIndex) - (bIndex === -1 ? 99 : bIndex);
	});
}

function isReasoningPeerModel(model: Model<Api>): boolean {
	const supported = getSupportedThinkingLevels(model);
	return Boolean(model.reasoning) || supported.some((level) => level !== "off");
}

function buildPickerOptions(
	host: PeerCommandHost,
	targetScope: SettingsScope,
): {
	items: SelectItem[];
	modelsByRef: Map<string, Model<Api>>;
} {
	const effective = host.settingsManager.getAdvisorSettings();
	const hasOverride = readScopeOverrides(host.settingsManager).some(({ scope }) => scope === targetScope);
	const items: SelectItem[] = [
		{
			value: PICKER_AUTO_VALUE,
			label: "Auto (Agent chooses)",
			description: `${effective.enabled && !effective.model ? "✓ active · " : ""}Let the agent select an eligible peer per review`,
		},
		{
			value: PICKER_OFF_VALUE,
			label: "Off",
			description: `${effective.enabled === false ? "✓ active · " : ""}Disable independent peer review`,
		},
	];

	if (hasOverride) {
		items.push({
			value: PICKER_CLEAR_VALUE,
			label: `Clear ${scopeLabel(targetScope)} override`,
			description: `Remove ${scopeLabel(targetScope)} override and inherit parent scope`,
		});
	}

	const catalog = modelPickerOptions(host.session.modelRegistry, host.session.model, effective);
	return { items: items.concat(catalog.items), modelsByRef: catalog.modelsByRef };
}

function savePeerSelection(
	host: PeerCommandHost,
	scope: SettingsScope,
	selection: "auto" | "off" | Model<Api>,
	thinkingLevel?: ThinkingLevel,
	done?: () => void,
): void {
	const model = typeof selection === "string" ? undefined : selection;
	host.settingsManager.setAdvisorSettings(
		selection === "off"
			? { enabled: false }
			: { enabled: true, model: model && formatModelRef(model), thinkingLevel },
		scope,
	);
	done?.();
	reportLiveConfiguration(host, scope, model);
}

class PeerModelPickerComponent extends Container implements Focusable {
	private readonly host: PeerCommandHost;
	private readonly targetScope: SettingsScope;
	private readonly done: () => void;
	private readonly searchInput: Input;
	private readonly modelList: SelectList;
	private readonly modelsByRef: Map<string, Model<Api>>;
	private effortStep: { container: Container; menu: SelectSubmenu } | null = null;
	private _focused = false;

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value && !this.effortStep;
	}

	constructor(host: PeerCommandHost, targetScope: SettingsScope, done: () => void) {
		super();
		this.host = host;
		this.targetScope = targetScope;
		this.done = done;

		const { items, modelsByRef } = buildPickerOptions(host, targetScope);
		this.modelsByRef = modelsByRef;

		const effective = host.settingsManager.getAdvisorSettings();
		const lead = host.session.model;
		const summaryParts = [
			`Scope: ${scopeLabel(targetScope)}`,
			`Current: ${formatAdvisorValue(effective)}`,
			...(lead ? [`Lead: ${formatModelRef(lead)}`] : []),
		];

		this.addChild(new DynamicBorder());
		this.modelList = createSelectorList({
			items,
			maxVisible: Math.min(Math.max(items.length, 4), 12),
			currentValue: effective.enabled === false ? PICKER_OFF_VALUE : (effective.model ?? PICKER_AUTO_VALUE),
			onSelect: (value) => this.handleModelSelect(value),
			onCancel: () => this.cancel(),
		});
		this.searchInput = mountModelSearch(this, "Peer / Advisor Model", summaryParts.join(" · "), this.modelList);
		this.addChild(new DynamicBorder());
	}

	private cancel(): void {
		this.done();
		this.host.ui.requestRender();
	}

	private handleModelSelect(value: string): void {
		if (value === PICKER_AUTO_VALUE || value === PICKER_OFF_VALUE) {
			const selection = value === PICKER_AUTO_VALUE ? "auto" : "off";
			savePeerSelection(this.host, this.targetScope, selection, undefined, this.done);
			return;
		}
		if (value === PICKER_CLEAR_VALUE) {
			this.done();
			clearAdvisorOverride(this.host.settingsManager, this.targetScope, (message) => this.host.showStatus(message));
			return;
		}

		const model = this.modelsByRef.get(value);
		if (!model) {
			this.done();
			this.host.showError(`Model "${value}" is no longer available.`);
			return;
		}

		if (!isReasoningPeerModel(model)) {
			savePeerSelection(this.host, this.targetScope, model, undefined, this.done);
			return;
		}

		this.openEffortStep(model);
	}

	private openEffortStep(model: Model<Api>): void {
		const ref = formatModelRef(model);
		const effective = this.host.settingsManager.getAdvisorSettings();
		const supportedLevels = reasoningLevelsForModel(model);
		const effortItems: SelectItem[] = [
			{
				value: EFFORT_AGENT_CHOOSES_VALUE,
				label: screenText().values.agentChooses,
				description: screenText().peer.choosesForEachReview,
			},
			...supportedLevels.map(thinkingLevelOption),
		];

		const menu = new SelectSubmenu(
			`Peer Thinking Effort · ${ref}`,
			"Choose effort or let the agent decide",
			effortItems,
			effective.model === ref && effective.thinkingLevel ? effective.thinkingLevel : EFFORT_AGENT_CHOOSES_VALUE,
			(value) => {
				const level = value === EFFORT_AGENT_CHOOSES_VALUE ? undefined : (value as ThinkingLevel);
				savePeerSelection(this.host, this.targetScope, model, level, this.done);
			},
			() => {
				this.effortStep = null;
				this.searchInput.focused = this._focused;
				this.invalidate();
				this.host.ui.requestRender();
			},
		);
		const container = new Container();
		container.addChild(new DynamicBorder());
		container.addChild(menu);
		container.addChild(new DynamicBorder());

		this.effortStep = { container, menu };
		this.searchInput.focused = false;
		this.invalidate();
		this.host.ui.requestRender();
	}

	handleInput(data: string): void {
		if (this.effortStep) {
			this.effortStep.menu.handleInput(data);
			return;
		}
		const kb = getKeybindings();
		if (kb.matches(data, "app.interrupt") || kb.matches(data, "app.clear")) this.cancel();
		else handleSelectorFilterInput(data, this.searchInput, this.modelList, kb);
	}

	render(width: number): string[] {
		return this.effortStep ? this.effortStep.container.render(width) : super.render(width);
	}

	invalidate(): void {
		super.invalidate();
		this.effortStep?.container.invalidate();
	}
}

export async function handlePeerCommand(host: PeerCommandHost, argsText: string): Promise<void> {
	const { scope, actionTokens } = parsePeerCommandArgs(argsText);
	const targetScope: SettingsScope = scope ?? host.settingsManager.getAdvisorSettingsScope() ?? "global";

	if (actionTokens.length === 0) {
		host.showSelector((done) => {
			const picker = new PeerModelPickerComponent(host, targetScope, done);
			return { component: picker, focus: picker };
		});
		return;
	}

	const primary = actionTokens[0]!.toLowerCase();
	if (primary === "status" && actionTokens.length === 1) {
		showPeerStatus(host);
		return;
	}

	if ((primary === "auto" || primary === "off") && actionTokens.length === 1) {
		savePeerSelection(host, targetScope, primary);
		return;
	}

	if (primary === "clear" && actionTokens.length === 1) {
		const clearScope = scope ?? host.settingsManager.getAdvisorSettingsScope();
		if (!clearScope) {
			host.showStatus("No peer override is currently active.");
			return;
		}
		clearAdvisorOverride(host.settingsManager, clearScope, (message) => host.showStatus(message));
		return;
	}

	if (actionTokens.length > 2) {
		host.showError("Usage: /peer [global|project|dir] [status|auto|off|clear|<provider/model> [effort]]");
		return;
	}

	const modelQuery = actionTokens[0]!;
	const effortToken = actionTokens[1]?.toLowerCase();
	const matches = exactModelReferenceMatches(modelQuery, host.session.modelRegistry.getAll());
	if (matches.length > 1 && !modelQuery.includes("/")) {
		const refs = matches.map(formatModelRef).join(", ");
		host.showError(`Model "${modelQuery}" matches multiple providers: ${refs}. Specify <provider/model>.`);
		return;
	}
	if (matches.length !== 1) {
		host.showError(`Model "${modelQuery}" was not found. Run /peer to pick from configured models.`);
		return;
	}
	const resolvedModel = matches[0]!;

	let thinkingLevel: ThinkingLevel | undefined;
	if (effortToken !== undefined) {
		const supported = getSupportedThinkingLevels(resolvedModel);
		if (!isValidThinkingLevel(effortToken)) {
			host.showError(`Unsupported thinking level "${actionTokens[1]}". Use one of: ${supported.join(", ")}.`);
			return;
		}
		if (!supported.includes(effortToken)) {
			host.showError(
				`Model ${formatModelRef(resolvedModel)} does not support "${effortToken}". Supported: ${supported.join(", ")}.`,
			);
			return;
		}
		thinkingLevel = effortToken;
	}

	savePeerSelection(host, targetScope, resolvedModel, thinkingLevel);
}
