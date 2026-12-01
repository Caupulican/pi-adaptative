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
	Input,
	type SelectItem,
	SelectList,
	Spacer,
	Text,
	type TUI,
} from "@caupulican/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { findExactModelReferenceMatch } from "../../core/model-resolver.ts";
import type { AdvisorSettings, Settings, SettingsScope } from "../../core/settings/settings-schema.ts";
import { isValidThinkingLevel } from "../../core/thinking-level.ts";
import type { ThinkingLevel } from "../../kernel/index.ts";
import { getSelectListTheme, theme } from "../../presentation/theme-model.ts";
import { formatAdvisorSummary } from "./components/advisor-settings-submenu.ts";
import { DynamicBorder } from "./components/dynamic-border.ts";
import { COMPACT_SELECTOR_LIST_LAYOUT, SelectorHeading } from "./components/selector-list.ts";
import { scopeLabel } from "./components/settings-submenu-primitives.ts";
import { THINKING_LEVEL_DESCRIPTIONS } from "./thinking-level-descriptions.ts";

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

function formatAuthStatusLabel(modelRegistry: AgentSession["modelRegistry"], model: Model<Api>): string {
	if (!modelRegistry.hasConfiguredAuth(model)) return "unauthenticated";
	if (modelRegistry.isUsingSubscription(model)) return "Subscription";
	if (modelRegistry.isUsingOAuth(model)) return "OAuth";
	const status = modelRegistry.getProviderAuthStatus(model.provider);
	switch (status.source) {
		case "environment":
			return status.label ? `Env (${status.label})` : "Env API key";
		case "stored":
			return "API key";
		case "runtime":
			return status.label ?? "Runtime auth";
		case "models_json_key":
		case "models_json_command":
			return "models.json";
		case "fallback":
			return status.label ?? "Configured";
		default:
			return "Configured";
	}
}

function authSortPriority(modelRegistry: AgentSession["modelRegistry"], model: Model<Api>): number {
	if (modelRegistry.isUsingSubscription(model) || modelRegistry.isUsingOAuth(model)) return 0;
	const credential = modelRegistry.authStorage.get(model.provider);
	if (credential?.type === "api_key") return 1;
	const status = modelRegistry.getProviderAuthStatus(model.provider);
	if (status.source === "runtime" || status.source === "environment") return 2;
	return 3;
}

function findProviderLimit(host: PeerCommandHost, provider: string) {
	const now = Date.now();
	return host.session
		.getProviderLoadView()
		.limits.find(
			(limit) =>
				(limit.provider === provider || limit.provider.startsWith(`${provider}#`)) && limit.limitedUntil > now,
		);
}

function reportLiveConfiguration(host: PeerCommandHost, targetScope: SettingsScope, selectedModel?: Model<Api>): void {
	const text = interfaceText().settingsScreen;
	const activeScope = host.settingsManager.getAdvisorSettingsScope();
	const effective = host.settingsManager.getAdvisorSettings();
	if (effective.error) {
		host.showWarning(text.statuses.peerError(effective.error));
		return;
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
		return;
	}

	if (effective.enabled === false) {
		host.showStatus(`${text.statuses.peerDisabled} (${scopeLabel(targetScope)})`);
		return;
	}

	if (selectedModel) {
		const canonicalRef = `${selectedModel.provider}/${selectedModel.id}`;
		const lead = host.session.model;
		if (lead && selectedModel.id === lead.id) {
			host.showWarning(
				`Peer ${canonicalRef} saved to ${scopeLabel(targetScope)}, but it matches the current lead model (${lead.provider}/${lead.id}) so independent peer review cannot use it while that lead is active.`,
			);
			return;
		}
		if (!host.session.modelRegistry.hasConfiguredAuth(selectedModel)) {
			host.showWarning(
				`Peer ${canonicalRef} saved to ${scopeLabel(targetScope)}, but provider "${selectedModel.provider}" is unauthenticated.`,
			);
			return;
		}
		const limit = findProviderLimit(host, selectedModel.provider);
		if (limit) {
			host.showWarning(
				`Peer ${canonicalRef} saved to ${scopeLabel(targetScope)}, but provider "${selectedModel.provider}" is currently rate-limited/exhausted (${limit.reason}${limit.detail ? `: ${limit.detail}` : ""}).`,
			);
			return;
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
		return;
	}

	const eligibleHint = effective.model
		? `eligible (${options.peers.length} matching)`
		: `${options.peers.length} eligible peer(s)`;
	host.showStatus(`${text.statuses.peerApplied(selection, scopeLabel(targetScope))} [${eligibleHint}]`);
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
		`Lead model: ${lead ? `${lead.provider}/${lead.id} (${host.session.thinkingLevel})` : "none"}`,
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
	}

	if (status) {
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
	const registry = host.session.modelRegistry;
	registry.refresh();
	const available = registry.getAvailable();
	const allModels = registry.getAll();
	const effective = host.settingsManager.getAdvisorSettings();
	const hasOverride = readScopeOverrides(host.settingsManager).some(({ scope }) => scope === targetScope);
	const lead = host.session.model;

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

	const modelsByRef = new Map<string, Model<Api>>();
	for (const model of available) {
		modelsByRef.set(`${model.provider}/${model.id}`, model);
	}
	if (effective.model && !modelsByRef.has(effective.model)) {
		const configured = findExactModelReferenceMatch(effective.model, allModels);
		if (configured) modelsByRef.set(`${configured.provider}/${configured.id}`, configured);
	}

	const sortedModels = [...modelsByRef.values()].sort((a, b) => {
		const aLead = lead && a.id === lead.id ? 1 : 0;
		const bLead = lead && b.id === lead.id ? 1 : 0;
		if (aLead !== bLead) return aLead - bLead;

		const aActive = effective.enabled && effective.model === `${a.provider}/${a.id}` ? 0 : 1;
		const bActive = effective.enabled && effective.model === `${b.provider}/${b.id}` ? 0 : 1;
		if (aActive !== bActive) return aActive - bActive;

		const authDelta = authSortPriority(registry, a) - authSortPriority(registry, b);
		if (authDelta !== 0) return authDelta;

		const providerDelta = registry
			.getProviderDisplayName(a.provider)
			.localeCompare(registry.getProviderDisplayName(b.provider));
		if (providerDelta !== 0) return providerDelta;

		return a.id.localeCompare(b.id);
	});

	for (const model of sortedModels) {
		const ref = `${model.provider}/${model.id}`;
		const parts: string[] = [];
		if (effective.enabled && effective.model === ref) {
			parts.push(effective.thinkingLevel ? `✓ active (${effective.thinkingLevel})` : "✓ active");
		}
		if (lead && model.id === lead.id) {
			parts.push("(current lead)");
		}
		parts.push(registry.getProviderDisplayName(model.provider));
		parts.push(formatAuthStatusLabel(registry, model));
		if (model.name && model.name !== model.id) {
			parts.push(model.name);
		}
		items.push({
			value: ref,
			label: ref,
			description: parts.join(" · "),
		});
	}

	return { items, modelsByRef };
}

class PeerModelPickerComponent extends Container implements Focusable {
	private readonly host: PeerCommandHost;
	private readonly targetScope: SettingsScope;
	private readonly done: () => void;
	private readonly searchInput: Input;
	private readonly modelList: SelectList;
	private readonly modelsByRef: Map<string, Model<Api>>;
	private effortStep: { model: Model<Api>; container: Container; selectList: SelectList } | null = null;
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
			...(lead ? [`Lead: ${lead.provider}/${lead.id}`] : []),
		];

		this.addChild(new DynamicBorder());
		this.addChild(new SelectorHeading("Peer / Advisor Model", summaryParts.join(" · ")));

		this.searchInput = new Input();
		this.searchInput.focused = true;
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));

		this.modelList = new SelectList(
			items,
			Math.min(Math.max(items.length, 4), 12),
			getSelectListTheme(),
			COMPACT_SELECTOR_LIST_LAYOUT,
		);
		const preselectedValue = effective.enabled === false ? PICKER_OFF_VALUE : (effective.model ?? PICKER_AUTO_VALUE);
		const initialIndex = items.findIndex((item) => item.value === preselectedValue);
		if (initialIndex !== -1) this.modelList.setSelectedIndex(initialIndex);

		this.modelList.onSelect = (item) => this.handleModelSelect(item.value);
		this.modelList.onCancel = () => this.cancel();
		this.addChild(this.modelList);

		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("dim", `  ${interfaceText().settingsScreen.hints.filterAndSelect}`), 0, 0));
		this.addChild(new DynamicBorder());
	}

	private cancel(): void {
		this.done();
		this.host.ui.requestRender();
	}

	private handleModelSelect(value: string): void {
		if (value === PICKER_AUTO_VALUE) {
			this.host.settingsManager.setAdvisorSettings(
				{ enabled: true, model: undefined, thinkingLevel: undefined },
				this.targetScope,
			);
			this.done();
			reportLiveConfiguration(this.host, this.targetScope);
			return;
		}
		if (value === PICKER_OFF_VALUE) {
			this.host.settingsManager.setAdvisorSettings({ enabled: false }, this.targetScope);
			this.done();
			reportLiveConfiguration(this.host, this.targetScope);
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
			this.saveModelSelection(model, undefined);
			return;
		}

		this.openEffortStep(model);
	}

	private openEffortStep(model: Model<Api>): void {
		const ref = `${model.provider}/${model.id}`;
		const effective = this.host.settingsManager.getAdvisorSettings();
		const supportedLevels = reasoningLevelsForModel(model);
		const effortItems: SelectItem[] = [
			{
				value: EFFORT_AGENT_CHOOSES_VALUE,
				label: interfaceText().settingsScreen.values.agentChooses,
				description: interfaceText().settingsScreen.peer.choosesForEachReview,
			},
			...supportedLevels.map((level) => ({
				value: level,
				label: level,
				description: THINKING_LEVEL_DESCRIPTIONS[level],
			})),
		];

		const selectList = new SelectList(
			effortItems,
			Math.min(effortItems.length, 10),
			getSelectListTheme(),
			COMPACT_SELECTOR_LIST_LAYOUT,
		);
		const currentEffort =
			effective.model === ref && effective.thinkingLevel ? effective.thinkingLevel : EFFORT_AGENT_CHOOSES_VALUE;
		const currentIndex = effortItems.findIndex((item) => item.value === currentEffort);
		if (currentIndex !== -1) selectList.setSelectedIndex(currentIndex);

		selectList.onSelect = (item) => {
			const thinkingLevel = item.value === EFFORT_AGENT_CHOOSES_VALUE ? undefined : (item.value as ThinkingLevel);
			this.saveModelSelection(model, thinkingLevel);
		};
		selectList.onCancel = () => {
			this.effortStep = null;
			this.searchInput.focused = this._focused;
			this.invalidate();
			this.host.ui.requestRender();
		};

		const container = new Container();
		container.addChild(new DynamicBorder());
		container.addChild(new SelectorHeading(`Peer Thinking Effort · ${ref}`, "Choose effort or let the agent decide"));
		container.addChild(selectList);
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("dim", `  ${interfaceText().settingsScreen.hints.select}`), 0, 0));
		container.addChild(new DynamicBorder());

		this.effortStep = { model, container, selectList };
		this.searchInput.focused = false;
		this.invalidate();
		this.host.ui.requestRender();
	}

	private saveModelSelection(model: Model<Api>, thinkingLevel: ThinkingLevel | undefined): void {
		const canonicalRef = `${model.provider}/${model.id}`;
		this.host.settingsManager.setAdvisorSettings(
			{ enabled: true, model: canonicalRef, thinkingLevel },
			this.targetScope,
		);
		this.done();
		reportLiveConfiguration(this.host, this.targetScope, model);
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (this.effortStep) {
			if (kb.matches(data, "app.interrupt") || kb.matches(data, "app.clear")) {
				this.effortStep.selectList.onCancel?.();
				return;
			}
			this.effortStep.selectList.handleInput(data);
			return;
		}

		if (kb.matches(data, "app.interrupt") || kb.matches(data, "app.clear")) {
			this.cancel();
			return;
		}
		if (
			kb.matches(data, "tui.select.up") ||
			kb.matches(data, "tui.select.down") ||
			kb.matches(data, "tui.select.confirm") ||
			kb.matches(data, "tui.select.cancel")
		) {
			this.modelList.handleInput(data);
			return;
		}

		this.searchInput.handleInput(data);
		this.modelList.setFilter(this.searchInput.getValue());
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

	if (primary === "auto" && actionTokens.length === 1) {
		host.settingsManager.setAdvisorSettings(
			{ enabled: true, model: undefined, thinkingLevel: undefined },
			targetScope,
		);
		reportLiveConfiguration(host, targetScope);
		return;
	}

	if (primary === "off" && actionTokens.length === 1) {
		host.settingsManager.setAdvisorSettings({ enabled: false }, targetScope);
		reportLiveConfiguration(host, targetScope);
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
	const allModels = host.session.modelRegistry.getAll();
	const resolvedModel = findExactModelReferenceMatch(modelQuery, allModels);
	if (!resolvedModel) {
		const ambiguousMatches = !modelQuery.includes("/")
			? allModels.filter((candidate) => candidate.id.toLowerCase() === modelQuery.toLowerCase())
			: [];
		if (ambiguousMatches.length > 1) {
			const refs = ambiguousMatches.map((candidate) => `${candidate.provider}/${candidate.id}`).join(", ");
			host.showError(`Model "${modelQuery}" matches multiple providers: ${refs}. Specify <provider/model>.`);
			return;
		}
		host.showError(`Model "${modelQuery}" was not found. Run /peer to pick from configured models.`);
		return;
	}

	let thinkingLevel: ThinkingLevel | undefined;
	if (effortToken !== undefined) {
		if (!isValidThinkingLevel(effortToken)) {
			host.showError(
				`Unsupported thinking level "${actionTokens[1]}". Use one of: off, minimal, low, medium, high, xhigh.`,
			);
			return;
		}
		const supported = getSupportedThinkingLevels(resolvedModel);
		if (!supported.includes(effortToken)) {
			host.showError(
				`Model ${resolvedModel.provider}/${resolvedModel.id} does not support "${effortToken}". Supported: ${supported.join(", ")}.`,
			);
			return;
		}
		thinkingLevel = effortToken;
	}

	const canonicalRef = `${resolvedModel.provider}/${resolvedModel.id}`;
	host.settingsManager.setAdvisorSettings({ enabled: true, model: canonicalRef, thinkingLevel }, targetScope);
	reportLiveConfiguration(host, targetScope, resolvedModel);
}
