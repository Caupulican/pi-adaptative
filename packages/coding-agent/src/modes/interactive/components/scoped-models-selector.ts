import type { Api, Model } from "@caupulican/pi-ai";
import { fuzzyFilter, getKeybindings, Key, matchesKey, Spacer, Text } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { formatModelRef } from "../../../core/models/model-identity.ts";
import { keyText } from "../../../presentation/keybinding-hints.ts";
import { catalogSearchTerms, catalogVisibilityLabel, modelOrder } from "../../../presentation/model-catalog.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import {
	formatDirtySelectorFooter,
	mountSelectorStatusFooter,
	SearchableListSurface,
	SelectorListState,
} from "./selector-list.ts";

/** Null follows the registry automatically. An explicit map retains the configured cycle and its positions. */
type EnabledOrder = Map<string, number> | null;

function modelCycleOrder(ids: Iterable<string> | null): EnabledOrder {
	if (ids === null) return null;
	const order = new Map<string, number>();
	for (const id of ids) if (!order.has(id)) order.set(id, order.size + 1);
	return order;
}

interface ModelItem {
	fullId: string;
	model: Model<Api> | undefined;
	searchText: string;
}

export interface ModelsConfig {
	allModels: Model<Api>[];
	enabledModelIds: string[] | null;
}

export interface ModelsCallbacks {
	/** Called whenever the enabled model set or order changes (session-only, no persist) */
	onChange: (enabledModelIds: string[] | null) => void | Promise<void>;
	/** Called when user wants to persist current selection to settings */
	onPersist: (enabledModelIds: string[] | null) => void | Promise<void>;
	onCancel: () => void;
}

/**
 * Component for enabling/disabling models for Ctrl+P cycling.
 * Changes are session-only until explicitly persisted with Ctrl+S.
 */
export class ScopedModelsSelectorComponent extends SearchableListSurface {
	private readonly modelsById = new Map<string, ModelItem>();
	private readonly automaticIds: string[] = [];
	private readonly catalog: ModelItem[];
	private readonly order = modelOrder<ModelItem>((item) => item.fullId);
	private enabledOrder: EnabledOrder = null;
	private items: ModelItem[] = [];
	private readonly listState = new SelectorListState<ModelItem>(() => this.updateList());

	private footerText: Text;
	private callbacks: ModelsCallbacks;
	private maxVisible = 8;
	private isDirty = false;

	constructor(config: ModelsConfig, callbacks: ModelsCallbacks) {
		super();
		this.callbacks = callbacks;

		// Bulk edits use the registry's order. Only the visible catalog follows version order.
		for (const model of config.allModels) {
			const fullId = formatModelRef(model);
			if (!model.catalogHidden) this.automaticIds.push(fullId);
			const searchText = `${model.id} ${model.provider} ${model.name} ${catalogSearchTerms(model)}`;
			this.modelsById.set(fullId, { fullId, model, searchText });
		}
		const enabled = modelCycleOrder(config.enabledModelIds);
		this.catalog = [
			...this.modelsById.values(),
			...[...(enabled?.keys() ?? [])]
				.filter((id) => !this.modelsById.has(id))
				.map((fullId) => ({
					fullId,
					model: undefined,
					searchText: fullId,
				})),
		].sort(this.order);

		// Header
		const text = interfaceText().selectors.scopedModels;
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("accent", theme.bold(text.title)), 0, 0));
		this.addChild(new Text(theme.fg("muted", text.sessionOnly(keyText("app.models.save"))), 0, 0));
		this.addChild(new Text(theme.fg("muted", text.orderHint), 0, 0));
		this.mountSearch();
		this.footerText = mountSelectorStatusFooter(this);
		this.setSelection(enabled);
	}

	private setSelection(enabled: EnabledOrder, keepId?: string): void {
		this.enabledOrder = enabled;
		this.items = this.catalog.filter((item) => item.model !== undefined || enabled?.has(item.fullId));
		this.refresh(keepId);
		this.footerText.setText(this.getFooterText());
	}

	private getFooterText(): string {
		const text = interfaceText().selectors.scopedModels;
		const unavailableCount = this.items.length - this.modelsById.size;
		const count = this.enabledOrder ? this.enabledOrder.size - unavailableCount : this.automaticIds.length;
		const countText =
			!this.enabledOrder && count === this.modelsById.size
				? text.allEnabled
				: text.enabledCount(count, this.modelsById.size, unavailableCount);
		const parts = [
			`${keyText("tui.select.confirm")} ${text.toggleHint}`,
			`${keyText("app.models.enableAll")} ${text.allHint}`,
			`${keyText("app.models.clearAll")} ${text.clearHint}`,
			`${keyText("app.models.toggleProvider")} ${text.providerHint}`,
			`${keyText("app.models.reorderUp")}/${keyText("app.models.reorderDown")} ${text.reorderHint}`,
			`${keyText("app.models.save")} ${text.saveHint}`,
			countText,
		];
		return formatDirtySelectorFooter(parts, this.isDirty);
	}

	private refresh(keepId?: string): void {
		const query = this.searchInput.getValue();
		const visible = query ? fuzzyFilter(this.items, query, (item) => item.searchText, this.order) : this.items;
		this.listState.refresh(visible, keepId === undefined ? undefined : (row) => row.fullId === keepId);
	}

	private change(enabledIds: Iterable<string> | null, keepId?: string): void {
		this.isDirty = true;
		this.setSelection(modelCycleOrder(enabledIds), keepId);
		this.callbacks.onChange(this.enabledOrder && [...this.enabledOrder.keys()]);
	}

	private changeMany(enable: boolean, targets?: ReadonlySet<string>): void {
		if (!enable) {
			const next = new Set(targets ? (this.enabledOrder?.keys() ?? this.automaticIds) : []);
			if (targets) for (const id of targets) next.delete(id);
			this.change(next);
			return;
		}
		// Unfiltered Enable All opts back into future catalog additions. Preserve offline rows
		// until the operator removes them, and keep filtered edits explicit.
		if (!this.enabledOrder || (!targets && this.items.length === this.modelsById.size)) {
			this.change(null);
			return;
		}
		const next = new Set(this.enabledOrder.keys());
		for (const id of this.automaticIds) if (!targets || targets.has(id)) next.add(id);
		this.change(next);
	}

	protected updateList(): void {
		const { listContainer } = this;
		listContainer.clear();
		const text = interfaceText().selectors.scopedModels;

		if (this.listState.items.length === 0) {
			listContainer.addChild(new Text(theme.fg("muted", text.empty), 0, 0));
			return;
		}

		this.renderChoices(this.listState, this.maxVisible, (item, _index, isSelected) => {
			const id = item.model?.id ?? item.fullId;
			const modelText = isSelected ? theme.fg("accent", id) : id;
			const providerBadge = theme.fg("muted", item.model ? ` [${item.model.provider}]` : text.unavailableBadge);
			const position = this.enabledOrder?.get(item.fullId);
			const cycleBadge = position === undefined ? "" : theme.fg("muted", ` · ${text.cyclePosition(position)}`);
			const visibility = item.model && catalogVisibilityLabel(item.model);
			this.appendToggleRow(
				isSelected,
				modelText + providerBadge + cycleBadge + (visibility ? theme.fg("muted", ` [${visibility}]`) : ""),
				item.model
					? (this.enabledOrder?.has(item.fullId) ?? (item.model.catalogHidden ? false : undefined))
					: false,
			);
		});

		const selected = this.listState.selected;
		if (selected) {
			this.appendDetail(`  ${selected.model ? text.modelName(selected.model.name) : text.modelUnavailable}`);
		}
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (this.listState.handleNavigation(data, "wrap", kb)) return;

		const item = this.listState.selected;
		const reorderUp = kb.matches(data, "app.models.reorderUp");
		if (reorderUp || kb.matches(data, "app.models.reorderDown")) {
			const position = item && this.enabledOrder?.get(item.fullId);
			if (!item || position === undefined || !this.enabledOrder) return;
			const next = [...this.enabledOrder.keys()];
			const index = position - 1;
			const target = index + (reorderUp ? -1 : 1);
			if (target < 0 || target >= next.length) return;
			[next[index], next[target]] = [next[target], next[index]];
			// The visible list may hide the neighboring model.
			this.change(next, item.fullId);
			return;
		}

		if (kb.matches(data, "tui.select.confirm")) {
			if (!item) return;
			const next = new Set(this.enabledOrder?.keys());
			if (!next.delete(item.fullId)) next.add(item.fullId);
			this.change(next);
			return;
		}

		const enable = kb.matches(data, "app.models.enableAll");
		if (enable || kb.matches(data, "app.models.clearAll")) {
			const targets = this.searchInput.getValue()
				? new Set(this.listState.items.map((row) => row.fullId))
				: undefined;
			this.changeMany(enable, targets);
			return;
		}

		if (kb.matches(data, "app.models.toggleProvider")) {
			if (item?.model) {
				const provider = item.model.provider;
				const enabled = this.enabledOrder;
				const ids = this.catalog
					.filter(
						(row) => row.model?.provider === provider && (!row.model.catalogHidden || enabled?.has(row.fullId)),
					)
					.map((row) => row.fullId);
				this.changeMany(!!enabled && ids.some((id) => !enabled.has(id)), new Set(ids));
			}
			return;
		}

		// Save/persist to settings
		if (kb.matches(data, "app.models.save")) {
			this.callbacks.onPersist(this.enabledOrder && [...this.enabledOrder.keys()]);
			this.isDirty = false;
			this.footerText.setText(this.getFooterText());
			return;
		}

		if (this.handleClear(data, () => this.refresh(), this.callbacks.onCancel)) return;

		// Escape - cancel
		if (matchesKey(data, Key.escape)) {
			this.callbacks.onCancel();
			return;
		}

		// Pass everything else to search input
		const previous = this.searchInput.getValue();
		this.searchInput.handleInput(data);
		if (this.searchInput.getValue() === previous) return;
		this.listState.selectedIndex = 0;
		this.refresh();
	}
}
