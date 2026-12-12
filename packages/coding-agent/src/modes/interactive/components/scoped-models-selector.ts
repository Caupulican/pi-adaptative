import type { Api, Model } from "@caupulican/pi-ai";
import { getKeybindings, Key, matchesKey, Spacer, Text } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { formatModelRef } from "../../../core/models/model-identity.ts";
import { keyText } from "../../../presentation/keybinding-hints.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import {
	formatDirtySelectorFooter,
	mountSelectorStatusFooter,
	SearchableListSurface,
	SelectorListState,
} from "./selector-list.ts";

// EnabledIds: null = all enabled (no filter), string[] = explicit ordered list
type EnabledIds = string[] | null;

function isEnabled(enabledIds: EnabledIds, id: string): boolean {
	return enabledIds === null || enabledIds.includes(id);
}

function toggle(enabledIds: EnabledIds, id: string): EnabledIds {
	if (enabledIds === null) return [id]; // First toggle: start with only this one
	const index = enabledIds.indexOf(id);
	if (index >= 0) return [...enabledIds.slice(0, index), ...enabledIds.slice(index + 1)];
	return [...enabledIds, id];
}

function enableAll(enabledIds: EnabledIds, allIds: string[], targetIds?: string[]): EnabledIds {
	if (enabledIds === null) return null; // Already all enabled
	const targets = targetIds ?? allIds;
	const result = [...enabledIds];
	for (const id of targets) {
		if (!result.includes(id)) result.push(id);
	}
	return result.length === allIds.length && result.every((id) => allIds.includes(id)) ? null : result;
}

function clearAll(enabledIds: EnabledIds, allIds: string[], targetIds?: string[]): EnabledIds {
	if (enabledIds === null) {
		return targetIds ? allIds.filter((id) => !targetIds.includes(id)) : [];
	}
	const targets = new Set(targetIds ?? enabledIds);
	return enabledIds.filter((id) => !targets.has(id));
}

function getSortedIds(enabledIds: EnabledIds, allIds: string[]): string[] {
	if (enabledIds === null) return allIds;
	const enabledSet = new Set(enabledIds);
	return [...enabledIds, ...allIds.filter((id) => !enabledSet.has(id))];
}

interface ModelItem {
	fullId: string;
	model: Model<Api> | undefined;
	enabled: boolean;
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
	private modelsById: Map<string, Model<Api>> = new Map();
	private allIds: string[] = [];
	private enabledIds: EnabledIds = null;
	private readonly listState = new SelectorListState<ModelItem>(() => this.updateList());

	private footerText: Text;
	private callbacks: ModelsCallbacks;
	private maxVisible = 8;
	private isDirty = false;

	constructor(config: ModelsConfig, callbacks: ModelsCallbacks) {
		super();
		this.callbacks = callbacks;

		for (const model of config.allModels) {
			const fullId = formatModelRef(model);
			this.modelsById.set(fullId, model);
			this.allIds.push(fullId);
		}

		this.enabledIds = config.enabledModelIds === null ? null : [...config.enabledModelIds];

		// Header
		const text = interfaceText().selectors.scopedModels;
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("accent", theme.bold(text.title)), 0, 0));
		this.addChild(new Text(theme.fg("muted", text.sessionOnly(keyText("app.models.save"))), 0, 0));
		this.mountSearch();
		this.footerText = mountSelectorStatusFooter(this);
		this.refresh();
	}

	private buildItems(): ModelItem[] {
		return getSortedIds(this.enabledIds, this.allIds).map((id) => ({
			fullId: id,
			model: this.modelsById.get(id),
			enabled: isEnabled(this.enabledIds, id),
		}));
	}

	private getFooterText(): string {
		const text = interfaceText().selectors.scopedModels;
		const enabledCount = this.enabledIds?.filter((id) => this.modelsById.has(id)).length ?? this.allIds.length;
		const unavailableCount = this.enabledIds ? this.enabledIds.length - enabledCount : 0;
		const allEnabled = this.enabledIds === null;
		const countText = allEnabled
			? text.allEnabled
			: text.enabledCount(enabledCount, this.allIds.length, unavailableCount);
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
		const items = this.filterItems(this.buildItems(), (item) =>
			item.model ? `${item.model.id} ${item.model.provider} ${item.model.name}` : item.fullId,
		);
		this.listState.refresh(items, keepId === undefined ? undefined : (row) => row.fullId === keepId);
		this.footerText.setText(this.getFooterText());
	}

	private change(enabledIds: EnabledIds, keepId?: string): void {
		this.enabledIds = enabledIds;
		this.isDirty = true;
		this.refresh(keepId);
		this.callbacks.onChange(this.enabledIds === null ? null : [...this.enabledIds]);
	}

	private updateList(): void {
		const { listContainer } = this;
		listContainer.clear();
		const text = interfaceText().selectors.scopedModels;

		if (this.listState.items.length === 0) {
			listContainer.addChild(new Text(theme.fg("muted", text.empty), 0, 0));
			return;
		}

		const allEnabled = this.enabledIds === null;

		const range = this.listState.visitVisible(this.maxVisible, (item, _index, isSelected) => {
			const id = item.model?.id ?? item.fullId;
			const modelText = isSelected ? theme.fg("accent", id) : id;
			const providerBadge = theme.fg("muted", item.model ? ` [${item.model.provider}]` : text.unavailableBadge);
			this.appendToggleRow(
				isSelected,
				modelText + providerBadge,
				!item.model ? false : allEnabled ? undefined : item.enabled,
			);
		});

		this.listState.appendScrollInfo(listContainer, range);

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
			if (!this.enabledIds || !item?.enabled) return;
			const index = this.enabledIds.indexOf(item.fullId);
			const target = index + (reorderUp ? -1 : 1);
			if (target < 0 || target >= this.enabledIds.length) return;
			const next = [...this.enabledIds];
			[next[index], next[target]] = [next[target], next[index]];
			// The visible list may be filtered or ordered by fuzzy score.
			this.change(next, item.fullId);
			return;
		}

		if (kb.matches(data, "tui.select.confirm")) {
			if (item) this.change(toggle(this.enabledIds, item.fullId));
			return;
		}

		const enable = kb.matches(data, "app.models.enableAll");
		if (enable || kb.matches(data, "app.models.clearAll")) {
			const targets = this.searchInput.getValue() ? this.listState.items.map((row) => row.fullId) : undefined;
			this.change((enable ? enableAll : clearAll)(this.enabledIds, this.allIds, targets));
			return;
		}

		if (kb.matches(data, "app.models.toggleProvider")) {
			if (item?.model) {
				const provider = item.model.provider;
				const ids = this.allIds.filter((id) => this.modelsById.get(id)?.provider === provider);
				const apply = ids.every((id) => isEnabled(this.enabledIds, id)) ? clearAll : enableAll;
				this.change(apply(this.enabledIds, this.allIds, ids));
			}
			return;
		}

		// Save/persist to settings
		if (kb.matches(data, "app.models.save")) {
			this.callbacks.onPersist(this.enabledIds === null ? null : [...this.enabledIds]);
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
		this.searchInput.handleInput(data);
		this.refresh();
	}
}
