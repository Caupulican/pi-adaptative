import { ANTIGRAVITY_EFFORT_ORDER, type Model, modelsAreEqual } from "@caupulican/pi-ai";
import type { Api } from "@caupulican/pi-ai/types";
import { getKeybindings, Spacer, Text, type TUI, visibleWidth } from "@caupulican/pi-tui";
import type { AuthStatus } from "../../../core/auth-storage.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { antigravityGeminiEffortFamily } from "../../../core/models/antigravity-effort.ts";
import { isLocalExecutionModel } from "../../../core/models/model-endpoint.ts";
import { modelIdentityKey } from "../../../core/models/model-identity.ts";
import type { ModelFavorite } from "../../../core/settings/settings-schema.ts";
import { harnessLog } from "../../../kernel/harness-log.ts";
import { formatSelectorActionHints, keyHint, keyText } from "../../../presentation/keybinding-hints.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { isOfflineModeEnabled } from "../../../utils/managed-tool-policy.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { clampSelectorIndex, SearchableListSurface, SelectorListState } from "./selector-list.ts";

/** The model registry members this module uses, declared by the module itself; the composition root passes the ModelRegistry. */
export interface ModelSelectorModelSource {
	find(provider: string, modelId: string): Model<Api> | undefined;
	getAvailable(): Model<Api>[];
	getError(): string | undefined;
	refresh(): void;
	isUsingSubscription(model: Model<Api>): boolean;
	isUsingOAuth(model: Model<Api>): boolean;
	getProviderAuthStatus(provider: string): AuthStatus;
	getProviderDisplayName(provider: string): string;
}

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface ModelSelectorSettingsSource {
	getModelFavorites(): ModelFavorite[];
	toggleModelFavorite(provider: string, modelId: string): void;
}

interface ModelItem {
	provider: string;
	id: string;
	model: Model<any>;
	displayName?: string;
	variants?: Model<any>[];
}

interface ScopedModelItem {
	model: Model<any>;
	thinkingLevel?: string;
}

type ModelScope = "all" | "favorites" | "subscriptions" | "api" | "scoped";

/** How a provider's models are paid for: a logged-in subscription or OAuth account, an API credential, or a model that runs locally. */
type AuthCategory = "subscription" | "api" | "local";

const AUTH_CATEGORY_ORDER: Record<AuthCategory, number> = { subscription: 0, api: 1, local: 2 };

/** The Tab order of scopes; "scoped" joins it only when the session has scoped models. */
const SCOPE_ORDER: readonly ModelScope[] = ["all", "favorites", "subscriptions", "api", "scoped"];

interface ProviderAuthInfo {
	category: AuthCategory;
	/** Short label for the credential behind the provider, shown on its group header and searchable. */
	badge: string;
	label: string;
}

/** One provider's models under a header that expands and retracts. */
interface ModelGroup {
	key: string;
	label: string;
	category: AuthCategory;
	badge: string;
	items: ModelItem[];
}

type SelectorRow =
	| { kind: "group"; group: ModelGroup; expanded: boolean }
	| { kind: "model"; item: ModelItem; group: ModelGroup };

function apiBadge(status: AuthStatus): string {
	const text = interfaceText().selectors.model;
	switch (status.source) {
		case "environment":
			return text.badgeApiEnvironment;
		case "stored":
			return text.badgeApiKey;
		case "models_json_key":
		case "models_json_command":
			return text.badgeApiModelsJson;
		default:
			return text.badgeApi;
	}
}

/** The word the owner reads for a scope; the scope's own id stays what the code switches on. */
function scopeLabel(scope: ModelScope): string {
	const text = interfaceText().selectors.model;
	switch (scope) {
		case "all":
			return text.scopeAll;
		case "favorites":
			return text.scopeFavorites;
		case "subscriptions":
			return text.scopeSubscriptions;
		case "api":
			return text.scopeApi;
		case "scoped":
			return text.scopeScoped;
	}
}

function groupAntigravityModels(models: Model<Api>[], currentModel?: Model<any>): ModelItem[] {
	const grouped = new Map<string, ModelItem[]>();
	const result: ModelItem[] = [];
	for (const model of models) {
		const item: ModelItem = {
			provider: model.provider,
			id: model.id,
			model,
			...(model.provider === "google-antigravity" ? { displayName: model.name } : {}),
		};
		const family = antigravityGeminiEffortFamily(model);
		if (!family) {
			result.push(item);
			continue;
		}
		const key = `${item.provider}\u0000${family}`;
		const variants = grouped.get(key) ?? [];
		variants.push(item);
		grouped.set(key, variants);
	}
	for (const [key, members] of grouped) {
		if (
			members.length < 2 ||
			new Set(members.map((item) => item.model.defaultThinkingLevel)).size !== members.length
		) {
			result.push(...members);
			continue;
		}
		const variants = members
			.map((item) => item.model)
			.sort(
				(a, b) =>
					ANTIGRAVITY_EFFORT_ORDER.indexOf(a.defaultThinkingLevel as (typeof ANTIGRAVITY_EFFORT_ORDER)[number]) -
					ANTIGRAVITY_EFFORT_ORDER.indexOf(b.defaultThinkingLevel as (typeof ANTIGRAVITY_EFFORT_ORDER)[number]),
			);
		const selected =
			variants.find((model) => modelsAreEqual(currentModel, model)) ??
			variants.find((model) => model.defaultThinkingLevel === "medium") ??
			variants.find((model) => model.defaultThinkingLevel === "high") ??
			variants[0]!;
		const [, displayName] = key.split("\u0000");
		result.push({ provider: members[0]!.provider, id: displayName!, model: selected, displayName, variants });
	}
	return result;
}

/**
 * Component that renders a model selector with search. Models sit under one header per provider (a subscription or
 * OAuth account, an API credential, or a local runtime); one header is expanded at a time, and a search or the
 * favorites view opens every header so the matches are visible.
 */
export class ModelSelectorComponent extends SearchableListSurface {
	private allModels: ModelItem[] = [];
	private scopedModelItems: ModelItem[] = [];
	private activeModels: ModelItem[] = [];
	private groups: ModelGroup[] = [];
	private readonly listState = new SelectorListState<SelectorRow>(() => this.updateList());
	private currentModel?: Model<any>;
	private modelRegistry: ModelSelectorModelSource;
	private settingsManager: ModelSelectorSettingsSource;
	private favoriteKeys = new Set<string>();
	private onSelectCallback: (model: Model<any>) => void;
	private onSelectAsDefaultCallback?: (model: Model<any>) => void;
	private onCancelCallback: () => void;
	private errorMessage?: string;
	private scopedModels: ReadonlyArray<ScopedModelItem>;
	private scope: ModelScope = "all";
	private readonly scopeText: Text;
	private readonly scopeHintText: Text;
	private providerAuth = new Map<string, ProviderAuthInfo>();
	/** The one header kept open while browsing; null when the operator retracted it. */
	private expandedGroupKey: string | null = null;
	/** Set by the expand-all key: every header stays open until it is pressed again. */
	private allGroupsExpanded = false;
	private loading = true;
	private lastQuery = "";

	constructor(
		tui: TUI,
		currentModel: Model<any> | undefined,
		settingsManager: ModelSelectorSettingsSource,
		modelRegistry: ModelSelectorModelSource,
		scopedModels: ReadonlyArray<ScopedModelItem>,
		onSelect: (model: Model<any>) => void,
		onCancel: () => void,
		initialSearchInput?: string,
		onSelectAsDefault?: (model: Model<any>) => void,
	) {
		super();

		this.currentModel = currentModel;
		this.settingsManager = settingsManager;
		this.modelRegistry = modelRegistry;
		this.refreshFavoriteKeys();
		this.scopedModels = scopedModels;
		this.scope = scopedModels.length > 0 ? "scoped" : "all";
		this.onSelectCallback = onSelect;
		this.onSelectAsDefaultCallback = onSelectAsDefault;
		this.onCancelCallback = onCancel;

		// Add top border
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		// Add hint about model filtering
		const text = interfaceText().selectors.model;
		if (scopedModels.length === 0) {
			this.addChild(new Text(theme.fg("warning", text.loginHint), 0, 0));
		}
		this.scopeText = new Text(this.getScopeText(), 0, 0);
		this.addChild(this.scopeText);
		this.scopeHintText = new Text(this.getScopeHintText(), 0, 0);
		this.addChild(this.scopeHintText);
		this.mountSearch(initialSearchInput);
		this.searchInput.onSubmit = () => this.confirmSelected();

		this.addChild(new Spacer(1));
		this.addChild(
			new Text(
				`${formatSelectorActionHints(Boolean(onSelectAsDefault))}  ${keyHint("app.models.toggleFavorite", text.pinHint)}  ${keyHint("app.models.toggleProvider", text.expandAllHint)}`,
				1,
			),
		);

		// Add bottom border
		this.addChild(new DynamicBorder());

		// Load models and do initial render
		this.loadModels().then(() => {
			this.loading = false;
			this.activeModels = this.getActiveModels();
			this.expandedGroupKey = this.currentModel?.provider ?? this.activeModels[0]?.provider ?? null;
			// Search input can change while the registry is loading.
			if (this.searchInput.getValue()) {
				this.lastQuery = "";
				this.filterModels();
			} else {
				this.groups = this.groupsOf(this.activeModels);
				this.rebuildRows({ modelKey: this.currentModelKey() });
			}
			tui.requestRender();
		});
	}

	private async loadModels(): Promise<void> {
		let models: Model<Api>[];

		// Refresh to pick up any changes to models.json
		this.modelRegistry.refresh();
		this.providerAuth.clear();

		// Check for models.json errors
		const loadError = this.modelRegistry.getError();
		if (loadError) {
			harnessLog.debug("ui", "models.json could not be loaded", () => ({ error: loadError }));
			this.errorMessage = interfaceText().selectors.model.loadFailed;
		}

		// Load available models (built-in models still work even if models.json failed)
		try {
			models = await this.modelRegistry.getAvailable();
		} catch (error) {
			harnessLog.debug("ui", "the model list could not be loaded", () => ({
				error: error instanceof Error ? error.message : String(error),
			}));
			this.errorMessage = interfaceText().selectors.model.listFailed;
			return;
		}

		this.allModels = this.sortModels(groupAntigravityModels(models, this.currentModel));
		this.scopedModelItems = groupAntigravityModels(
			this.scopedModels.map(({ model }) => this.modelRegistry.find(model.provider, model.id) ?? model),
			this.currentModel,
		);
	}

	private sortModels(models: ModelItem[]): ModelItem[] {
		const sorted = [...models];
		// Sort: favorites first, then current model, provider, and id.
		sorted.sort((a, b) => {
			const aIsCurrent = modelsAreEqual(this.currentModel, a.model);
			const bIsCurrent = modelsAreEqual(this.currentModel, b.model);
			const aIsFavorite = this.isFavorite(a);
			const bIsFavorite = this.isFavorite(b);
			if (aIsFavorite !== bIsFavorite) return aIsFavorite ? -1 : 1;
			if (aIsCurrent && !bIsCurrent) return -1;
			if (!aIsCurrent && bIsCurrent) return 1;
			return a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id);
		});
		return sorted;
	}

	private refreshFavoriteKeys(): void {
		this.favoriteKeys = new Set(
			this.settingsManager
				.getModelFavorites()
				.map((favorite) => modelIdentityKey(favorite.provider, favorite.modelId)),
		);
	}

	private currentModelKey(): string | undefined {
		const current = this.activeModels.find((item) => this.isCurrent(item));
		return current ? modelIdentityKey(current.provider, current.id) : undefined;
	}

	private isCurrent(item: ModelItem): boolean {
		return (item.variants ?? [item.model]).some((model) => modelsAreEqual(this.currentModel, model));
	}

	private isFavorite(item: ModelItem): boolean {
		return (item.variants ?? [item.model]).some((model) =>
			this.favoriteKeys.has(modelIdentityKey(item.provider, model.id)),
		);
	}

	/** The credential behind a provider's models; auth is keyed per provider and locality so mixed endpoints cache accurately. */
	private authInfo(item: ModelItem): ProviderAuthInfo {
		const text = interfaceText().selectors.model;
		const isLocalModel = isLocalExecutionModel(item.model);
		const cacheKey = `${item.provider}\0${isLocalModel ? "local" : "remote"}`;
		const cached = this.providerAuth.get(cacheKey);
		if (cached) return cached;
		const label = this.modelRegistry.getProviderDisplayName(item.provider);
		const status = this.modelRegistry.getProviderAuthStatus(item.provider);
		let info: ProviderAuthInfo;
		if (this.modelRegistry.isUsingSubscription(item.model))
			info = { category: "subscription", badge: text.badgeSubscription, label };
		else if (this.modelRegistry.isUsingOAuth(item.model))
			info = { category: "subscription", badge: text.badgeOAuth, label };
		else if (
			item.provider === "needle" ||
			isLocalModel ||
			(status.source === "runtime" && status.label === "no API key required")
		)
			info = { category: "local", badge: text.badgeLocal, label };
		else info = { category: "api", badge: apiBadge(status), label };
		this.providerAuth.set(cacheKey, info);
		return info;
	}

	private getActiveModels(): ModelItem[] {
		if (this.scope === "scoped") return this.scopedModelItems;
		if (this.scope === "subscriptions")
			return this.allModels.filter((item) => this.authInfo(item).category === "subscription");
		if (this.scope === "api") return this.allModels.filter((item) => this.authInfo(item).category !== "subscription");
		if (this.scope === "favorites")
			return this.allModels.flatMap((item) => {
				const pinned = (item.variants ?? [item.model]).filter((model) =>
					this.favoriteKeys.has(modelIdentityKey(item.provider, model.id)),
				);
				if (pinned.length === 0) return [];
				if (!item.variants) return [item];
				const selected = pinned.find((model) => model.id === item.model.id) ?? pinned[0]!;
				return [{ ...item, model: selected, variants: pinned }];
			});
		return this.allModels;
	}

	private availableScopes(): ModelScope[] {
		return SCOPE_ORDER.filter((scope) => scope !== "scoped" || this.scopedModels.length > 0);
	}

	private getScopeText(): string {
		const text = interfaceText().selectors.model;
		const parts = this.availableScopes().map((scope) =>
			theme.fg(this.scope === scope ? "accent" : "muted", scopeLabel(scope)),
		);
		return `${theme.fg("muted", text.scopesLabel)}${parts.join(theme.fg("muted", text.scopeSeparator))}`;
	}

	private getScopeHintText(): string {
		const offlineBadge = isOfflineModeEnabled() ? `  ${theme.fg("warning", interfaceText().common.offline)}` : "";
		return (
			keyHint("app.models.toggleFavoritesTab", interfaceText().selectors.model.tabsHint) +
			theme.fg(
				"muted",
				` (${this.availableScopes()
					.map((scope) => scopeLabel(scope))
					.join("/")})`,
			) +
			offlineBadge
		);
	}

	private refreshScope(scope = this.scope): void {
		const selected = this.listState.selected;
		const scopeChanged = scope !== this.scope;
		this.scope = scope;
		this.activeModels = this.getActiveModels();
		this.filterModels(
			selected?.kind === "model" ? modelIdentityKey(selected.item.provider, selected.item.id) : undefined,
			scopeChanged,
		);
		if (scopeChanged) {
			this.scopeText.setText(this.getScopeText());
			this.scopeHintText.setText(this.getScopeHintText());
		}
	}

	private searchText(item: ModelItem): string {
		const { id, provider, displayName, variants } = item;
		const auth = this.authInfo(item);
		const accountWords =
			auth.category === "subscription" ? interfaceText().selectors.modelSearch.subscriptionAccount : auth.category;
		return `${id} ${provider} ${provider}/${id} ${displayName ?? ""} ${variants?.map((model) => model.id).join(" ") ?? ""} ${auth.label} ${auth.badge} ${accountWords}`;
	}

	private filterModels(preferredKey?: string, scopeChanged = false): void {
		const query = this.searchInput.getValue();
		const matches = this.filterItems(this.activeModels, (item) => this.searchText(item));
		const pinned: ModelItem[] = [];
		const other: ModelItem[] = [];
		for (const item of matches) (this.isFavorite(item) ? pinned : other).push(item);
		this.groups = this.groupsOf([...pinned, ...other]);
		// If a scope lost its open header, open its first group unless the user explicitly retracted it.
		if (
			scopeChanged &&
			this.expandedGroupKey !== null &&
			!this.groups.some((group) => group.key === this.expandedGroupKey)
		) {
			// Preserve the header-only fallback index before expanding the new provider.
			if (!this.allOpen())
				this.listState.selectedIndex = clampSelectorIndex(this.listState.selectedIndex, this.groups.length);
			this.expandedGroupKey = this.groups[0]?.key ?? null;
		}
		const queryChanged = query !== this.lastQuery;
		this.lastQuery = query;
		this.rebuildRows(preferredKey ? { modelKey: preferredKey } : { firstModel: queryChanged && query !== "" });
	}

	/** The providers of these models as headers: subscriptions first, then API, then local; the open and favorite ones lead their category. */
	private groupsOf(items: ModelItem[]): ModelGroup[] {
		const groups = new Map<string, ModelGroup>();
		for (const item of items) {
			let group = groups.get(item.provider);
			if (!group) {
				const auth = this.authInfo(item);
				group = { key: item.provider, label: auth.label, category: auth.category, badge: auth.badge, items: [] };
				groups.set(item.provider, group);
			}
			group.items.push(item);
		}
		const rank = (group: ModelGroup): number =>
			(group.items.some((item) => this.isCurrent(item)) ? 0 : 2) +
			(group.items.some((item) => this.isFavorite(item)) ? 0 : 1);
		return [...groups.values()].sort(
			(a, b) =>
				AUTH_CATEGORY_ORDER[a.category] - AUTH_CATEGORY_ORDER[b.category] ||
				rank(a) - rank(b) ||
				a.label.localeCompare(b.label),
		);
	}

	/** Every header is open while a search is active, in the favorites and scoped views, or after the expand-all key. */
	private allOpen(): boolean {
		return (
			this.allGroupsExpanded ||
			this.searchInput.getValue() !== "" ||
			this.scope === "favorites" ||
			this.scope === "scoped"
		);
	}

	private rebuildRows(target?: { modelKey?: string; groupKey?: string; firstModel?: boolean }): void {
		const open = this.allOpen();
		const rows: SelectorRow[] = [];
		for (const group of this.groups) {
			const expanded = open || group.key === this.expandedGroupKey;
			rows.push({ kind: "group", group, expanded });
			if (expanded) for (const item of group.items) rows.push({ kind: "model", item, group });
		}
		this.listState.refresh(rows, (row) => {
			if (target?.modelKey !== undefined) {
				return row.kind === "model" && modelIdentityKey(row.item.provider, row.item.id) === target.modelKey;
			}
			if (target?.groupKey !== undefined) return row.kind === "group" && row.group.key === target.groupKey;
			return !!target?.firstModel && row.kind === "model";
		});
	}

	/** Opens one header (closing the others) and moves onto its current or first model. */
	private expandGroup(group: ModelGroup): void {
		this.expandedGroupKey = group.key;
		const inside = group.items.find((item) => this.isCurrent(item)) ?? group.items[0];
		this.rebuildRows(inside ? { modelKey: modelIdentityKey(inside.provider, inside.id) } : { groupKey: group.key });
	}

	/** Closes the open header and keeps the selection on it. Does nothing while every header is held open. */
	private retractGroup(group: ModelGroup): boolean {
		if (this.allOpen()) return false;
		this.expandedGroupKey = null;
		this.rebuildRows({ groupKey: group.key });
		return true;
	}

	private confirmSelected(): void {
		const row = this.listState.selected;
		if (!row) return;
		if (row.kind === "model") {
			this.onSelectCallback(row.item.model);
			return;
		}
		// Enter steps into a group held open by the current search or view.
		if (!row.expanded || !this.retractGroup(row.group)) this.expandGroup(row.group);
	}

	private updateList(): void {
		const { listContainer } = this;
		listContainer.clear();

		const range = this.listState.visitVisible(10, (row, _index, isSelected) => {
			const prefix = isSelected ? theme.fg("accent", "→ ") : " ".repeat(visibleWidth("→ "));
			let line: string;
			if (row.kind === "group") {
				const holdsCurrent = row.group.items.some((item) => this.isCurrent(item));
				const title = isSelected ? theme.fg("accent", row.group.label) : row.group.label;
				const detail = theme.fg("muted", `[${row.group.badge}] ${row.group.items.length}`);
				const checkmark = holdsCurrent ? theme.fg("success", " ✓") : "";
				line = `${prefix}${theme.fg("accent", row.expanded ? "▾" : "▸")} ${title} ${detail}${checkmark}`;
			} else {
				const { item } = row;
				const favoriteMark = this.isFavorite(item) ? theme.fg("accent", "★ ") : " ".repeat(visibleWidth("★ "));
				const modelText = isSelected
					? theme.fg("accent", item.displayName ?? item.id)
					: (item.displayName ?? item.id);
				const checkmark = this.isCurrent(item) ? theme.fg("success", " ✓") : "";
				line = `${prefix}  ${favoriteMark}${modelText}${checkmark}`;
			}
			const rowText = isSelected && theme.hasBg("selectedBg") ? theme.bg("selectedBg", `${line} `) : line;

			listContainer.addChild(new Text(rowText, 0, 0));
		});
		this.listState.appendScrollInfo(listContainer, range);

		// Show loading skeleton, error message, or "no results" if empty
		if (this.loading && this.listState.items.length === 0) {
			listContainer.addChild(new Text(theme.fg("dim", "  ░░░░░░░░░░░░░░░░░░░░░░░░  ···"), 0, 0));
			listContainer.addChild(new Text(theme.fg("dim", "  ░░░░░░░░░░░░░░░░░░  ···"), 0, 0));
		} else if (this.errorMessage) {
			// Show error in red
			const errorLines = this.errorMessage.split("\n");
			for (const line of errorLines) {
				listContainer.addChild(new Text(theme.fg("error", line), 0, 0));
			}
		} else if (this.listState.items.length === 0) {
			listContainer.addChild(new Text(theme.fg("muted", this.emptyText()), 0, 0));
		} else {
			const selected = this.listState.selected;
			if (!selected) return;
			const text = interfaceText().selectors.model;
			const detail =
				selected.kind === "group"
					? text.groupDetail(
							selected.group.label,
							selected.group.badge,
							selected.group.items.length,
							keyHint(
								"tui.select.confirm",
								selected.expanded && !this.allOpen() ? text.retractHint : text.expandHint,
							),
						)
					: selected.item.variants
						? text.effortDetail(
								selected.item.model.defaultThinkingLevel,
								keyHint("app.models.effortLower", text.lowerHint),
								keyHint("app.models.effortHigher", text.higherHint),
							)
						: text.modelName(selected.item.model.name);
			this.appendDetail(detail);
		}
	}

	private emptyText(): string {
		const text = interfaceText().selectors.model;
		if (this.searchInput.getValue()) return text.emptyMatching;
		if (this.scope === "favorites")
			return text.emptyFavorites(keyText("app.models.toggleFavorite"), scopeLabel("all"));
		if (this.scope === "subscriptions") return text.emptySubscriptions;
		if (this.scope === "api") return text.emptyApi;
		return text.emptyMatching;
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "app.models.toggleFavoritesTab")) {
			const scopes = this.availableScopes();
			this.refreshScope(scopes[(scopes.indexOf(this.scope) + 1) % scopes.length]!);
			return;
		}
		if (kb.matches(keyData, "app.models.toggleProvider")) {
			const row = this.listState.selected;
			this.allGroupsExpanded = !this.allGroupsExpanded;
			this.rebuildRows(
				row
					? row.kind === "model"
						? { modelKey: modelIdentityKey(row.item.provider, row.item.id) }
						: { groupKey: row.group.key }
					: undefined,
			);
			return;
		}
		if (kb.matches(keyData, "app.models.toggleFavorite")) {
			const selected = this.listState.selected;
			if (selected?.kind === "model") {
				this.settingsManager.toggleModelFavorite(selected.item.provider, selected.item.model.id);
				this.refreshFavoriteKeys();
				this.allModels = this.sortModels(this.allModels);
				this.refreshScope();
			}
			return;
		}
		const lower = kb.matches(keyData, "app.models.effortLower");
		if (lower || kb.matches(keyData, "app.models.effortHigher")) {
			const selected = this.listState.selected;
			if (selected?.kind === "group") {
				if (lower) this.retractGroup(selected.group);
				else if (!selected.expanded) this.expandGroup(selected.group);
				return;
			}
			if (selected?.item.variants) {
				const item = selected.item;
				const variants = item.variants!;
				const index = variants.findIndex((model) => model.id === item.model.id);
				item.model = variants[Math.max(0, Math.min(variants.length - 1, index + (lower ? -1 : 1)))]!;
				for (const other of [...this.allModels, ...this.scopedModelItems]) {
					if (
						modelIdentityKey(other.provider, other.id) === modelIdentityKey(item.provider, item.id) &&
						other.variants?.some((model) => model.id === item.model.id)
					)
						other.model = item.model;
				}
				this.updateList();
				return;
			}
			// A model without effort variants: Left retracts its header and lands on it.
			if (selected && lower && this.retractGroup(selected.group)) return;
		}
		if (this.listState.handleNavigation(keyData, "wrap", kb)) return;
		if (kb.matches(keyData, "tui.select.confirm")) {
			this.confirmSelected();
		}
		// Ctrl+S to set as default
		else if (this.onSelectAsDefaultCallback && kb.matches(keyData, "app.models.save")) {
			const selected = this.listState.selected;
			if (selected?.kind === "model") {
				this.onSelectAsDefaultCallback(selected.item.model);
			}
		}
		// Escape or Ctrl+C
		else if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
		}
		// Pass everything else to search input
		else {
			this.searchInput.handleInput(keyData);
			this.filterModels();
		}
	}
}
