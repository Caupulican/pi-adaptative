/**
 * Interactive `/settings -> Worker delegation` submenu: displays effective delegation policy and live worker model
 * preview while persisting only scope-local patches (preserving sibling pins and untouched keys across scopes).
 */

import { Container, type Focusable, type SelectItem, type SettingItem } from "@caupulican/pi-tui";
import {
	ORCHESTRATION_THINKING_LEVELS,
	type OrchestrationModelBinding,
	type OrchestrationThinkingLevel,
} from "../../../core/orchestration/contracts.ts";
import {
	MAX_WORKER_DELEGATION_MAX_USD,
	MAX_WORKER_ROUTE_PROVIDERS,
	normalizeWorkerDelegationLayer,
} from "../../../core/settings/settings-rules.ts";
import type {
	SettingsScope,
	WorkerAccountPolicy,
	WorkerDelegationSettings,
	WorkerThinkingPolicy,
} from "../../../core/settings/settings-schema.ts";
import type { WorkerDelegationSettingsPatch } from "../../../core/settings/worker-delegation-settings.ts";
import type { ThinkingLevel } from "../../../kernel/index.ts";
import {
	ModelSelectionSubmenu,
	SelectSubmenu,
	SettingsListSubmenu,
	screenText,
	TextInputSubmenu,
} from "./settings-submenu-primitives.ts";

const ROUTE_ACTION_AUTO = "__worker_route_auto__";
const ROUTE_ACTION_ADD_PROVIDER = "__worker_route_add_provider__";
const ROUTE_ACTION_ADD_MODEL = "__worker_route_add_model__";
const ROUTE_ENTRY_PREFIX = "__worker_route_entry__:";

export interface WorkerDelegationEditableView {
	/** Effective merged settings currently in force across scopes. */
	readonly effective: {
		readonly enabled: boolean;
		readonly maxUsd: number;
		readonly maxWallClockMs: number;
		readonly writeEnabled: boolean;
		readonly account: WorkerAccountPolicy;
		readonly thinking: WorkerThinkingPolicy;
		readonly routeProviders: readonly string[];
		readonly defaultPin?: OrchestrationModelBinding;
	};
	/** Raw layer stored on the currently selected scope (`global` or `project`). */
	readonly scopeLayer: WorkerDelegationSettings | undefined;
	/** Authoritative source of `effective.defaultPin` under `compileWorkerModelPinPolicy` precedence (`global` > `directoryProfile` > `project`). */
	readonly defaultPinSource?: SettingsScope;
	/** Whether the global layer explicitly defines `routeProviders`. */
	readonly globalHasRouteProviders: boolean;
	/** Live resolved worker model ref (`provider/modelId`) under current settings and auth. */
	readonly previewModel?: string;
	/** Bare provider id -> live latest eligible workhorse model id for inline hints. */
	readonly latestWorkhorseByProvider: Readonly<Record<string, string | undefined>>;
}

export interface WorkerDelegationSubmenuOptions {
	readState: (scope: SettingsScope) => WorkerDelegationEditableView;
	providerOptions: SelectItem[];
	modelOptions: SelectItem[];
	resolveModelThinkingLevels?: (modelPattern: string | undefined) => ThinkingLevel[] | undefined;
	onPatch: (patch: WorkerDelegationSettingsPatch, scope: SettingsScope) => void;
	onCancel: () => void;
	initialScope?: SettingsScope;
}

function formatRouteSummary(view: WorkerDelegationEditableView): string {
	const routes = view.effective.routeProviders;
	if (routes.length === 0) return screenText().workerDelegation.routing.autoValue(view.previewModel);
	if (routes.length <= 2) return routes.join(", ");
	return `${routes.slice(0, 2).join(", ")} (+${routes.length - 2})`;
}

function formatDefaultPinSummary(pin: OrchestrationModelBinding | undefined): string {
	if (!pin) return screenText().workerDelegation.defaultPin.autoValue;
	const ref = `${pin.provider}/${pin.modelId}`;
	return pin.thinkingLevel ? `${ref} (${pin.thinkingLevel})` : ref;
}

function parseProviderModelRef(raw: string): { provider: string; modelId: string } | undefined {
	const trimmed = raw.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash >= trimmed.length - 1) return undefined;
	const provider = trimmed.slice(0, slash).trim();
	const modelId = trimmed.slice(slash + 1).trim();
	return provider && modelId ? { provider, modelId } : undefined;
}

function defaultThinkingForPin(
	modelPattern: string,
	currentThinking: OrchestrationThinkingLevel | undefined,
	resolveLevels?: (modelPattern: string | undefined) => ThinkingLevel[] | undefined,
): OrchestrationThinkingLevel {
	const supported = (resolveLevels?.(modelPattern) ?? []).filter((level): level is OrchestrationThinkingLevel =>
		(ORCHESTRATION_THINKING_LEVELS as readonly string[]).includes(level),
	);
	if (currentThinking && supported.includes(currentThinking)) return currentThinking;
	if (supported.includes("medium")) return "medium";
	if (supported.length > 0) return supported[0]!;
	return "off";
}

class WorkerRouteProvidersSubmenu extends Container implements Focusable {
	private listMenu!: SelectSubmenu;
	private child: SelectSubmenu | ModelSelectionSubmenu | null = null;
	private hasFocus = false;
	private readonly scope: SettingsScope;
	private readonly options: WorkerDelegationSubmenuOptions;
	private readonly onDone: () => void;

	constructor(scope: SettingsScope, options: WorkerDelegationSubmenuOptions, onDone: () => void) {
		super();
		this.scope = scope;
		this.options = options;
		this.onDone = onDone;
		this.rebuild();
	}

	private activeRoutes(view: WorkerDelegationEditableView): string[] {
		return [...(view.scopeLayer?.routeProviders ?? view.effective.routeProviders)];
	}

	private saveRoutes(next: string[]): void {
		const view = this.options.readState(this.scope);
		const deduped = Array.from(new Set(next.map((entry) => entry.trim()).filter(Boolean))).slice(
			0,
			MAX_WORKER_ROUTE_PROVIDERS,
		);
		if (deduped.length === 0) {
			// On project scope with global routes present, an empty array overrides global to Automatic; otherwise clear.
			const cleared = this.scope === "project" && view.globalHasRouteProviders ? [] : undefined;
			this.options.onPatch({ routeProviders: cleared }, this.scope);
		} else {
			this.options.onPatch({ routeProviders: deduped }, this.scope);
		}
	}

	private rebuild(): void {
		this.clear();
		const text = screenText().workerDelegation.routing;
		const view = this.options.readState(this.scope);
		const routes = view.effective.routeProviders;

		const items: SelectItem[] = [
			{
				value: ROUTE_ACTION_AUTO,
				label: text.useAutomatic,
				description: text.useAutomaticDescription,
			},
			{
				value: ROUTE_ACTION_ADD_PROVIDER,
				label: text.addProvider,
				description: text.addProviderDescription,
			},
			{
				value: ROUTE_ACTION_ADD_MODEL,
				label: text.addModel,
				description: text.addModelDescription,
			},
			...routes.map((entry, index) => {
				const isProvider = !entry.includes("/");
				const latest = isProvider ? view.latestWorkhorseByProvider[entry] : undefined;
				return {
					value: `${ROUTE_ENTRY_PREFIX}${index}`,
					label: `${index + 1}. ${entry}`,
					description: isProvider ? text.entryProviderDescription(latest) : text.entryModelDescription,
				};
			}),
		];

		this.listMenu = new SelectSubmenu(
			text.title,
			text.subtitle(view.previewModel),
			items,
			items[0]?.value ?? ROUTE_ACTION_AUTO,
			(value) => this.handleSelect(value),
			this.onDone,
		);
		this.addChild(this.listMenu);
	}

	private addRoute(route: string | undefined): void {
		if (route !== undefined) {
			const next = this.activeRoutes(this.options.readState(this.scope));
			if (route) next.push(route);
			this.saveRoutes(next);
		}
		this.child = null;
		this.rebuild();
	}

	private handleSelect(value: string): void {
		const text = screenText().workerDelegation.routing;
		if (value === ROUTE_ACTION_AUTO) {
			this.saveRoutes([]);
			this.rebuild();
			return;
		}
		if (value === ROUTE_ACTION_ADD_PROVIDER) {
			this.child = new SelectSubmenu(
				text.addProviderTitle,
				text.addProviderSubtitle,
				this.options.providerOptions,
				"",
				(provider) => this.addRoute(provider),
				() => {
					this.child = null;
				},
			);
			return;
		}
		if (value === ROUTE_ACTION_ADD_MODEL) {
			const picker = screenText().modelPicker.workerModel;
			this.child = new ModelSelectionSubmenu(
				this.options.modelOptions,
				"",
				(selected) => this.addRoute(selected.trim() || undefined),
				() => {
					this.child = null;
				},
				{
					...picker,
					manualDescription: picker.customDescription,
					customEmptyValue: "",
				},
			);
			return;
		}
		if (value.startsWith(ROUTE_ENTRY_PREFIX)) {
			const index = Number.parseInt(value.slice(ROUTE_ENTRY_PREFIX.length), 10);
			const view = this.options.readState(this.scope);
			const routes = this.activeRoutes(view);
			const entry = routes[index];
			if (!entry) return;
			const actions: SelectItem[] = [
				...(index > 0
					? [
							{ value: "top", label: text.moveToTop },
							{ value: "up", label: text.moveUp },
						]
					: []),
				{ value: "remove", label: text.removeEntry },
			];
			this.child = new SelectSubmenu(
				text.entryActionsTitle(entry),
				text.entryActionsDescription,
				actions,
				actions[0]?.value ?? "remove",
				(action) => {
					const updated = [...routes];
					if (action === "top" && index > 0) {
						updated.unshift(...updated.splice(index, 1));
					} else if (action === "up" && index > 0) {
						[updated[index - 1], updated[index]] = [updated[index]!, updated[index - 1]!];
					} else if (action === "remove") {
						updated.splice(index, 1);
					}
					this.saveRoutes(updated);
					this.child = null;
					this.rebuild();
				},
				() => {
					this.child = null;
				},
			);
		}
	}

	get focused(): boolean {
		return this.hasFocus;
	}

	set focused(value: boolean) {
		this.hasFocus = value;
		(this.child ?? this.listMenu).focused = value;
	}

	handleInput(data: string): void {
		const active = this.child ?? this.listMenu;
		active.handleInput(data);
		const next = this.child ?? this.listMenu;
		if (active !== next) {
			active.focused = false;
			next.focused = this.focused;
		}
	}

	renderInViewport(width: number, height: number): string[] {
		return (this.child ?? this.listMenu).renderInViewport(width, height);
	}

	render(width: number): string[] {
		return this.child ? this.child.render(width) : super.render(width);
	}

	invalidate(): void {
		super.invalidate();
		this.child?.invalidate?.();
	}
}

export class WorkerDelegationSettingsSubmenu extends SettingsListSubmenu {
	constructor(options: WorkerDelegationSubmenuOptions) {
		super();
		let scope: SettingsScope = options.initialScope ?? "global";
		const initial = options.readState(scope);
		const text = screenText().workerDelegation;
		const editLimit =
			(field: "maxUsd" | "maxWallClockMs"): NonNullable<SettingItem["submenu"]> =>
			(_currentValue, done) => {
				const current = options.readState(scope);
				const budget = field === "maxUsd";
				return new TextInputSubmenu(
					budget ? text.budgetTitle : text.millisecondsTitle,
					budget ? text.budgetDescription(MAX_WORKER_DELEGATION_MAX_USD) : text.millisecondsDescription,
					String(current.effective[field]),
					(value) => {
						const normalized = normalizeWorkerDelegationLayer({ [field]: Number(value.trim()) });
						if (!normalized || !Object.hasOwn(normalized, field)) return done();
						const limit = normalized[field];
						options.onPatch({ [field]: limit }, scope);
						refreshRows();
						done(String(limit));
					},
					() => done(),
					budget ? text.budgetHint(MAX_WORKER_DELEGATION_MAX_USD) : text.millisecondsHint,
				);
			};

		const rows = {
			scope: {
				id: "worker-delegation-scope",
				label: text.scope.label,
				description: text.scope.description,
				currentValue: "",
				values: ["global", "project"],
				valueLabels: screenText().valueLabels.scope,
			},
			enabled: {
				id: "worker-delegation-enabled",
				label: text.enabled.label,
				description: text.enabled.description,
				currentValue: "",
				values: ["true", "false"],
				valueLabels: screenText().valueLabels.onOff,
			},
			account: {
				id: "worker-delegation-account",
				label: text.account.label,
				description: text.account.description,
				currentValue: "",
				values: ["other", "same"],
				valueLabels: screenText().valueLabels.workerAccount,
			},
			thinking: {
				id: "worker-delegation-thinking",
				label: text.thinking.label,
				description: text.thinking.description,
				currentValue: "",
				values: ["step_down", "inherit"],
				valueLabels: screenText().valueLabels.workerThinking,
			},
			routing: {
				id: "worker-delegation-routing",
				label: text.routing.label,
				description: "",
				currentValue: "",
				submenu: (_currentValue, done) =>
					new WorkerRouteProvidersSubmenu(scope, options, () => {
						refreshRows();
						done();
					}),
			},
			defaultPin: {
				id: "worker-delegation-default-pin",
				label: text.defaultPin.label,
				description: "",
				currentValue: "",
				submenu: (_currentValue, done) => {
					const current = options.readState(scope);
					const picker = screenText().modelPicker.workerPin;
					const currentRef = current.effective.defaultPin
						? `${current.effective.defaultPin.provider}/${current.effective.defaultPin.modelId}`
						: "";
					const pinOptions: SelectItem[] = [
						{
							value: "",
							label: text.defaultPin.autoOption,
							description: text.defaultPin.autoOptionDescription,
						},
						...options.modelOptions,
					];
					return new ModelSelectionSubmenu(
						pinOptions,
						currentRef,
						(value) => {
							const trimmed = value.trim();
							if (!trimmed) {
								options.onPatch({ defaultModelPin: undefined }, scope);
							} else {
								const parsed = parseProviderModelRef(trimmed);
								if (parsed) {
									const thinkingLevel = defaultThinkingForPin(
										`${parsed.provider}/${parsed.modelId}`,
										current.effective.defaultPin?.thinkingLevel,
										options.resolveModelThinkingLevels,
									);
									options.onPatch(
										{
											defaultModelPin: { provider: parsed.provider, modelId: parsed.modelId, thinkingLevel },
										},
										scope,
									);
								}
							}
							refreshRows();
							done();
						},
						() => done(),
						{
							...picker,
							manualDescription: picker.customDescription,
							customEmptyValue: "",
						},
					);
				},
			},
			defaultPinThinking: {
				id: "worker-delegation-default-pin-thinking",
				label: text.defaultPinThinking.label,
				description: text.defaultPinThinking.description,
				currentValue: "",
				submenu: (_currentValue, done) => {
					const current = options.readState(scope);
					const pin = current.effective.defaultPin;
					if (!pin) {
						return new SelectSubmenu(
							text.defaultPinThinking.title,
							text.defaultPinThinking.descriptionSubmenu,
							[{ value: "", label: text.defaultPin.autoValue }],
							"",
							() => done(),
							() => done(),
						);
					}
					const ref = `${pin.provider}/${pin.modelId}`;
					const levels = (options.resolveModelThinkingLevels?.(ref) ?? [...ORCHESTRATION_THINKING_LEVELS]).filter(
						(level): level is OrchestrationThinkingLevel =>
							(ORCHESTRATION_THINKING_LEVELS as readonly string[]).includes(level),
					);
					return new SelectSubmenu(
						text.defaultPinThinking.title,
						text.defaultPinThinking.descriptionSubmenu,
						levels.map((level) => ({ value: level, label: level })),
						pin.thinkingLevel ?? levels[0] ?? "off",
						(selected) => {
							if (selected) {
								options.onPatch(
									{
										defaultModelPin: {
											provider: pin.provider,
											modelId: pin.modelId,
											thinkingLevel: selected as OrchestrationThinkingLevel,
										},
									},
									scope,
								);
							}
							refreshRows(options.readState(scope), text.defaultPin.autoValue);
							done();
						},
						() => done(),
					);
				},
			},
			maxUsd: {
				id: "worker-delegation-max-usd",
				label: text.budget.label,
				description: text.budget.description,
				currentValue: "",
				submenu: editLimit("maxUsd"),
			},
			maxWallClockMs: {
				id: "worker-delegation-max-wall-clock-ms",
				label: text.milliseconds.label,
				description: text.milliseconds.description,
				currentValue: "",
				submenu: editLimit("maxWallClockMs"),
			},
			writeEnabled: {
				id: "worker-delegation-write-enabled",
				label: text.writeEnabled.label,
				description: text.writeEnabled.description,
				currentValue: "",
				values: ["true", "false"],
				valueLabels: screenText().valueLabels.onOff,
			},
		} satisfies Record<string, SettingItem>;

		const refreshRows = (view = options.readState(scope), autoValue?: string): void => {
			const { effective } = view;
			const labels = screenText().workerDelegation;
			const inherited =
				scope === "project" && view.scopeLayer?.routeProviders === undefined && view.globalHasRouteProviders;
			rows.scope.currentValue = scope;
			rows.enabled.currentValue = String(effective.enabled);
			rows.account.currentValue = effective.account;
			rows.thinking.currentValue = effective.thinking;
			rows.routing.currentValue = formatRouteSummary(view);
			rows.routing.description = labels.routing.description(view.previewModel, inherited);
			rows.defaultPin.currentValue = formatDefaultPinSummary(effective.defaultPin);
			rows.defaultPin.description = labels.defaultPin.description(
				scope === "project" && view.defaultPinSource === "global",
			);
			rows.defaultPinThinking.currentValue =
				effective.defaultPin?.thinkingLevel ?? autoValue ?? labels.defaultPin.autoValue;
			rows.maxUsd.currentValue = String(effective.maxUsd);
			rows.maxWallClockMs.currentValue = String(effective.maxWallClockMs);
			rows.writeEnabled.currentValue = String(effective.writeEnabled);
		};
		refreshRows(initial, text.defaultPin.autoValue);
		this.mountSettingsList(
			Object.values(rows),
			(id, newValue) => {
				switch (id) {
					case "worker-delegation-scope":
						// Switching save scope only updates which scope receives future edits; it writes nothing.
						scope = newValue as SettingsScope;
						break;
					case "worker-delegation-enabled":
						options.onPatch({ enabled: newValue === "true" }, scope);
						break;
					case "worker-delegation-account":
						options.onPatch({ account: newValue as WorkerAccountPolicy }, scope);
						break;
					case "worker-delegation-thinking":
						options.onPatch({ thinking: newValue as WorkerThinkingPolicy }, scope);
						break;
					case "worker-delegation-write-enabled":
						options.onPatch({ writeEnabled: newValue === "true" }, scope);
						break;
					default:
						return;
				}
				refreshRows();
			},
			options.onCancel,
		);
	}
}
