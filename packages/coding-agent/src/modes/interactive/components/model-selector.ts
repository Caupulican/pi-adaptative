import { ANTIGRAVITY_EFFORT_ORDER, type Model, modelsAreEqual } from "@caupulican/pi-ai";
import type { Api } from "@caupulican/pi-ai/types";
import { fuzzyFilter, getKeybindings, Spacer, Text, type TUI, visibleWidth } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { antigravityGeminiEffortFamily } from "../../../core/models/antigravity-effort.ts";
import type { ModelCatalogOptions } from "../../../core/models/catalog-reference.ts";
import { isLocalExecutionModel } from "../../../core/models/model-endpoint.ts";
import { modelIdentityKey } from "../../../core/models/model-identity.ts";
import type { ModelFavorite } from "../../../core/settings/settings-schema.ts";
import type { AuthStatus } from "../../../core/storage/auth-storage.ts";
import { harnessLog } from "../../../kernel/harness-log.ts";
import { formatSelectorActionHints, keyHint, keyText } from "../../../presentation/keybinding-hints.ts";
import { catalogSearchTerms, catalogVisibilityLabel, modelOrder } from "../../../presentation/model-catalog.ts";
import { authStatusDetail } from "../../../presentation/oauth-status.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { isOfflineModeEnabled } from "../../../utils/managed-tool-policy.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { clampSelectorIndex, SearchableListSurface, SelectorListState } from "./selector-list.ts";

/** The model registry members this module uses, declared by the module itself; the composition root passes the ModelRegistry. */
export interface ModelSelectorModelSource {
	find(provider: string, modelId: string): Model<Api> | undefined;
	getAvailable(options?: ModelCatalogOptions): Model<Api>[] | Promise<Model<Api>[]>;
	subscribeRefresh?(listener: () => void): () => void;
	getError(): string | undefined;
	refreshForDiscovery(): Promise<void>;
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
interface ModelGroup extends ProviderAuthInfo {
	key: string;
	rows: ModelRow[];
	current?: ModelItem;
	favorite: boolean;
}

type ModelRow = { kind: "model"; item: ModelItem; favorite: boolean; searchText?: string };
type SelectorRow = { kind: "group"; group: ModelGroup; expanded: boolean } | ModelRow;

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
 * Browse one provider at a time. When several providers are open, show their models together
 * by version with each provider and account label beside its model.
 */
export class ModelSelectorComponent extends SearchableListSurface {
	private allModels: ModelItem[] = [];
	private scopedModelItems: ModelItem[] = [];
	private catalog: ModelRow[] = [];
	private groups: ModelGroup[] = [];
	private readonly order = modelOrder<ModelRow>(
		(row) => row.item.model.id,
		(a, b) => Number(b.favorite) - Number(a.favorite) || (this.lastQuery ? 0 : a.item.id.localeCompare(b.item.id)),
	);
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
	private loadRevision = 0;
	private disposed = false;
	private unsubscribeRefresh?: () => void;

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
		discovery?: Promise<void>,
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

		const redraw = (initial = false, pending?: Promise<void>) => {
			void this.loadModels(pending).then((revision) => {
				if (revision !== this.loadRevision || this.disposed) return;
				this.loading = false;
				this.refreshScope(this.scope, initial);
				tui.requestRender();
			});
		};
		this.unsubscribeRefresh = modelRegistry.subscribeRefresh?.(() => {
			if (!this.disposed) redraw(this.loading);
		});
		redraw(true, discovery ?? modelRegistry.refreshForDiscovery());
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.unsubscribeRefresh?.();
		this.unsubscribeRefresh = undefined;
	}

	private async loadModels(discovery?: Promise<void>): Promise<number | undefined> {
		const revision = ++this.loadRevision;
		const current = () => !this.disposed && revision === this.loadRevision;
		let models: Model<Api>[];
		try {
			if (discovery) await discovery;
			if (!current()) return undefined;
			models = await this.modelRegistry.getAvailable({ includeHidden: true });
			if (!current()) return undefined;
			this.providerAuth.clear();
			const loadError = this.modelRegistry.getError();
			this.errorMessage = loadError ? interfaceText().selectors.model.loadFailed : undefined;
			if (loadError) harnessLog.debug("ui", "models.json could not be loaded", () => ({ error: loadError }));
		} catch (error) {
			if (!current()) return undefined;
			harnessLog.debug("ui", "the model list could not be loaded", () => ({ error: String(error) }));
			this.errorMessage = interfaceText().selectors.model.listFailed;
			return revision;
		}

		this.allModels = groupAntigravityModels(models, this.currentModel);
		this.scopedModelItems = groupAntigravityModels(
			this.scopedModels.flatMap(({ model }) => {
				// A retired or out-of-scope subscription row cannot be restored from the old selection.
				if (model.provider === "command-code") return models.filter((item) => modelsAreEqual(item, model));
				return [this.modelRegistry.find(model.provider, model.id) ?? model];
			}),
			this.currentModel,
		);
		return revision;
	}

	private refreshFavoriteKeys(): void {
		this.favoriteKeys = new Set(
			this.settingsManager
				.getModelFavorites()
				.map((favorite) => modelIdentityKey(favorite.provider, favorite.modelId)),
		);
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
		const detail = authStatusDetail(status)?.text;
		if (detail) info.badge += ` · ${detail}`;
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

	private refreshScope(scope = this.scope, initial = false): void {
		const selected = this.listState.selected;
		const scopeChanged = scope !== this.scope;
		this.scope = scope;
		const items = this.getActiveModels();
		this.groups = this.groupsOf(items);
		this.catalog = this.groups.flatMap((group) => group.rows);
		let preferred = selected?.kind === "model" ? selected.item : undefined;
		if (initial) {
			this.expandedGroupKey =
				this.currentModel?.provider ??
				items.find((item) => this.isFavorite(item))?.provider ??
				items[0]?.provider ??
				null;
			// A query entered during loading takes precedence over the current model.
			this.lastQuery = "";
			if (!this.searchInput.getValue()) preferred = items.find((item) => this.isCurrent(item));
		}
		this.filterModels(preferred && modelIdentityKey(preferred.provider, preferred.id), scopeChanged);
		if (!initial && !scopeChanged && selected?.kind === "group") this.rebuildRows({ groupKey: selected.group.key });
		if (scopeChanged) {
			this.scopeText.setText(this.getScopeText());
			this.scopeHintText.setText(this.getScopeHintText());
		}
	}

	private searchText(row: ModelRow): string {
		if (row.searchText !== undefined) return row.searchText;
		const { item } = row;
		const { id, provider, displayName, variants } = item;
		const auth = this.authInfo(item);
		const accountWords =
			auth.category === "subscription" ? interfaceText().selectors.modelSearch.subscriptionAccount : auth.category;
		row.searchText = `${id} ${provider} ${provider}/${id} ${displayName ?? ""} ${variants?.map((model) => model.id).join(" ") ?? ""} ${auth.label} ${auth.badge} ${accountWords} ${catalogSearchTerms(item.model)}`;
		return row.searchText;
	}

	private filterModels(preferredKey?: string, scopeChanged = false): void {
		const query = this.searchInput.getValue();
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
				group = { key: item.provider, ...this.authInfo(item), rows: [], favorite: false };
				groups.set(item.provider, group);
			}
			const favorite = this.isFavorite(item);
			group.favorite ||= favorite;
			if (this.isCurrent(item)) group.current = item;
			group.rows.push({ kind: "model", item, favorite });
		}
		const rank = (group: ModelGroup): number => (group.current ? 0 : 2) + (group.favorite ? 0 : 1);
		return [...groups.values()].sort(
			(a, b) =>
				AUTH_CATEGORY_ORDER[a.category] - AUTH_CATEGORY_ORDER[b.category] ||
				rank(a) - rank(b) ||
				a.label.localeCompare(b.label),
		);
	}

	/** A search, the favorites and scoped views, and the expand-all key reveal all matching providers. */
	private allOpen(): boolean {
		return (
			this.allGroupsExpanded ||
			this.searchInput.getValue() !== "" ||
			this.scope === "favorites" ||
			this.scope === "scoped"
		);
	}

	private visibleRows(): SelectorRow[] {
		if (this.allOpen()) {
			return fuzzyFilter(this.catalog, this.lastQuery, (row) => this.searchText(row), this.order);
		}
		const rows: SelectorRow[] = [];
		for (const group of this.groups) {
			const expanded = group.key === this.expandedGroupKey;
			rows.push({ kind: "group", group, expanded });
			if (expanded) for (const row of group.rows.toSorted(this.order)) rows.push(row);
		}
		return rows;
	}

	private rebuildRows(target?: { modelKey?: string; groupKey?: string; firstModel?: boolean }): void {
		this.listState.refresh(this.visibleRows(), (row) => {
			if (target?.modelKey !== undefined) {
				return row.kind === "model" && modelIdentityKey(row.item.provider, row.item.id) === target.modelKey;
			}
			if (target?.groupKey !== undefined)
				return (row.kind === "group" ? row.group.key : row.item.provider) === target.groupKey;
			return !!target?.firstModel && row.kind === "model";
		});
	}

	/** Opens one header (closing the others) and moves onto its current or first model. */
	private expandGroup(group: ModelGroup): void {
		this.expandedGroupKey = group.key;
		const current = group.current;
		this.rebuildRows(current ? { modelKey: modelIdentityKey(current.provider, current.id) } : { firstModel: true });
	}

	/** Closes the open header and keeps the selection on it. Does nothing while every header is held open. */
	private retractGroup(key: string): boolean {
		if (this.allOpen()) return false;
		this.expandedGroupKey = null;
		this.rebuildRows({ groupKey: key });
		return true;
	}

	private confirmSelected(): void {
		const row = this.listState.selected;
		if (!row) return;
		if (row.kind === "model") {
			this.onSelectCallback(row.item.model);
			return;
		}
		if (row.expanded) this.retractGroup(row.group.key);
		else this.expandGroup(row.group);
	}

	protected updateList(): void {
		const { listContainer } = this;
		listContainer.clear();

		this.renderChoices(this.listState, 10, (row, _index, isSelected) => {
			const prefix = isSelected ? theme.fg("accent", "→ ") : " ".repeat(visibleWidth("→ "));
			let line: string;
			if (row.kind === "group") {
				const title = isSelected ? theme.fg("accent", row.group.label) : row.group.label;
				const detail = theme.fg("muted", `[${row.group.badge}] ${row.group.rows.length}`);
				const checkmark = row.group.current ? theme.fg("success", " ✓") : "";
				line = `${prefix}${theme.fg("accent", row.expanded ? "▾" : "▸")} ${title} ${detail}${checkmark}`;
			} else {
				const { item } = row;
				const favoriteMark = row.favorite ? theme.fg("accent", "★ ") : " ".repeat(visibleWidth("★ "));
				const modelText = isSelected
					? theme.fg("accent", item.displayName ?? item.id)
					: (item.displayName ?? item.id);
				const checkmark = this.isCurrent(item) ? theme.fg("success", " ✓") : "";
				const auth = this.authInfo(item);
				const provider = this.allOpen() ? theme.fg("muted", ` [${auth.label} · ${auth.badge}]`) : "";
				const visibility = catalogVisibilityLabel(item.model);
				line = `${prefix}  ${favoriteMark}${modelText}${checkmark}${provider}${visibility ? theme.fg("muted", ` [${visibility}]`) : ""}`;
			}
			const rowText = isSelected && theme.hasBg("selectedBg") ? theme.bg("selectedBg", `${line} `) : line;

			listContainer.addChild(new Text(rowText, 0, 0));
		});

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
							selected.group.rows.length,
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
			const plan = selected.kind === "model" ? selected.item.model.catalogMinimumPlan : undefined;
			this.appendDetail(plan ? `${detail} · ${text.catalogPlan(plan)}` : detail);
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
			if (row?.kind === "model" && !this.allOpen()) this.expandedGroupKey = row.item.provider;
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
				this.refreshScope();
			}
			return;
		}
		const lower = kb.matches(keyData, "app.models.effortLower");
		if (lower || kb.matches(keyData, "app.models.effortHigher")) {
			const selected = this.listState.selected;
			if (selected?.kind === "group") {
				if (lower) this.retractGroup(selected.group.key);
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
			if (selected && lower && this.retractGroup(selected.item.provider)) return;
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
			if (this.searchInput.getValue() !== this.lastQuery) this.filterModels();
		}
	}
}
