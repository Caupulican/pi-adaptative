import { fuzzyFilter } from "../fuzzy.ts";
import { getKeybindings } from "../keybindings.ts";
import { libraryText } from "../library-text.ts";
import { getCenteredVisibleRange, listNavigationIndex, listPositionText } from "../list-window.ts";
import { type Component, type Focusable, isFocusable } from "../tui.ts";
import { padLine, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../utils.ts";
import { Input } from "./input.ts";

export interface SettingItem {
	/** Unique identifier for this setting */
	id: string;
	/** Display label (left side) */
	label: string;
	/** Optional description shown when selected */
	description?: string;
	/** Current value to display (right side) */
	currentValue: string;
	/** If provided, Enter/Space cycles through these values */
	values?: string[];
	/**
	 * Optional display text per machine value, shown in place of the raw value. Rendering only:
	 * `currentValue`, `values` and the change callbacks keep the machine values. A value without a label shows as-is.
	 */
	valueLabels?: Readonly<Record<string, string>>;
	/** If provided, Enter opens this submenu. Receives current value and done callback. */
	submenu?: (currentValue: string, done: (selectedValue?: string) => void) => Component;
}

export interface SettingsListTheme {
	label: (text: string, selected: boolean) => string;
	value: (text: string, selected: boolean) => string;
	description: (text: string) => string;
	cursor: string;
	hint: (text: string) => string;
	selectedRow?: (text: string) => string;
}

export interface SettingsListOptions {
	enableSearch?: boolean;
}

export class SettingsList implements Component, Focusable {
	private items: SettingItem[];
	private filteredItems: SettingItem[];
	private theme: SettingsListTheme;
	private selectedIndex = 0;
	private maxVisible: number;
	private pageRows: number;
	private onChange: (id: string, newValue: string) => void;
	private onCancel: () => void;
	private searchInput?: Input;
	private searchEnabled: boolean;
	private hasFocus = false;
	private submenu?: { component?: Component };
	private detailPage = 0;
	private detailPages = 1;

	constructor(
		items: SettingItem[],
		maxVisible: number,
		theme: SettingsListTheme,
		onChange: (id: string, newValue: string) => void,
		onCancel: () => void,
		options: SettingsListOptions = {},
	) {
		this.items = items;
		this.filteredItems = items;
		this.maxVisible = maxVisible;
		this.pageRows = maxVisible;
		this.theme = theme;
		this.onChange = onChange;
		this.onCancel = onCancel;
		this.searchEnabled = options.enableSearch ?? false;
		if (this.searchEnabled) {
			this.searchInput = new Input();
		}
	}

	/** Update an item's currentValue */
	updateValue(id: string, newValue: string): void {
		const item = this.items.find((i) => i.id === id);
		if (item) {
			item.currentValue = newValue;
		}
	}

	private get displayItems(): SettingItem[] {
		return this.searchEnabled ? this.filteredItems : this.items;
	}

	private get hasActiveSearchQuery(): boolean {
		return Boolean(this.searchInput?.getValue());
	}

	get focused(): boolean {
		return this.hasFocus;
	}

	set focused(value: boolean) {
		this.hasFocus = value;
		this.syncFocus();
	}

	private syncFocus(): void {
		if (this.searchInput) this.searchInput.focused = this.hasFocus && !this.submenu;
		const child = this.submenu?.component;
		if (child && isFocusable(child)) child.focused = this.hasFocus;
	}

	private closeSubmenu(): void {
		const child = this.submenu?.component;
		if (child && isFocusable(child)) child.focused = false;
		this.submenu = undefined;
		this.syncFocus();
	}

	/**
	 * Select the item with this id and open it, exactly as confirming it would: a submenu item
	 * opens its submenu, a cycling item advances its value. Returns false when no item has that id,
	 * so a caller can tell "opened" from "unknown id" instead of silently showing the plain list.
	 */
	openItem(id: string): boolean {
		const index = this.displayItems.findIndex((item) => item.id === id);
		if (index === -1) return false;
		if (this.submenu) this.closeSubmenu();
		this.selectedIndex = index;
		this.activateItem();
		return true;
	}

	invalidate(): void {
		this.submenu?.component?.invalidate();
	}

	render(width: number): string[] {
		return this.submenu?.component?.render(width) ?? this.renderMainList(width, Infinity);
	}

	renderInViewport(width: number, maxRows: number): string[] {
		const budget = Number.isFinite(maxRows) ? Math.max(1, Math.floor(maxRows)) : Infinity;
		const child = this.submenu?.component;
		if (child) return child.renderInViewport?.(width, budget) ?? child.render(width);
		return this.renderMainList(width, budget);
	}

	private renderMainList(width: number, budget: number): string[] {
		const lines: string[] = [];
		if (this.searchInput && budget >= 2) {
			for (const line of this.searchInput.render(width)) lines.push(truncateToWidth(line, width, "", false, true));
		}

		const displayItems = this.displayItems;
		if (this.items.length === 0 || displayItems.length === 0) {
			this.detailPages = 1;
			const message = this.items.length === 0 ? libraryText().noSettingsAvailable : libraryText().noMatchingSettings;
			lines.push(this.hintLine(message, width));
			return this.searchEnabled ? this.addHintLine(lines, width, budget) : lines;
		}

		// Reserve room for the value before shortening labels. The cursor and columns stay aligned on every row.
		const cursor = truncateToWidth(this.theme.cursor, width, "");
		const gutter = " ".repeat(visibleWidth(cursor));
		const available = width - gutter.length;
		const separator = available >= 16 ? "  " : " ";
		const columns = Math.max(0, available - separator.length);
		const reserve = Math.min(columns, Math.max(3, Math.floor(columns / 3)));
		const desired = this.items.reduce((widest, item) => Math.max(widest, visibleWidth(item.label)), 0);
		const labelWidth = available < 6 ? available : Math.min(30, desired, columns - reserve);
		const valueWidth = Math.max(0, columns - labelWidth);
		const detail = displayItems[this.selectedIndex]?.description;
		const description = detail && available > 0 ? wrapTextWithAnsi(detail, available) : [];
		// Keep the selection and search cursor visible. The hint line carries navigation for longer warnings.
		const room = budget - lines.length;
		const body = Math.max(1, room - 1);
		const floor = Math.min(3, Math.ceil(body / 2));
		this.pageRows = Math.max(
			1,
			Math.min(this.maxVisible, Math.max(floor, Math.min(body, this.maxVisible + 2) - description.length)),
		);
		const range = getCenteredVisibleRange(this.selectedIndex, displayItems.length, this.pageRows);
		const choices = range.endIndex - range.startIndex;
		const details = Math.min(description.length, body - choices);
		this.detailPages = details ? Math.ceil(description.length / details) : 1;
		// The host measures the natural height before requesting a bounded frame.
		if (this.detailPages > 1) this.detailPage = Math.min(this.detailPage, this.detailPages - 1);
		const position = listPositionText(range, this.selectedIndex, displayItems.length, width);
		let spare = body - choices - details;
		const showPosition = position && spare > 0;
		if (showPosition) spare--;
		if (lines.length && spare > 0) {
			lines.push("");
			spare--;
		}

		// Render visible items
		for (let i = range.startIndex; i < range.endIndex; i++) {
			const item = displayItems[i];
			if (!item) continue;

			const isSelected = i === this.selectedIndex;
			const prefix = isSelected ? cursor : gutter;
			const labelText = this.theme.label(truncateToWidth(item.label, labelWidth, "…", true), isSelected);
			const shownValue =
				item.valueLabels && Object.hasOwn(item.valueLabels, item.currentValue)
					? item.valueLabels[item.currentValue]
					: item.currentValue;
			const valueText =
				valueWidth > 0
					? separator + this.theme.value(truncateToWidth(shownValue, valueWidth, "…"), isSelected)
					: "";
			const row = truncateToWidth(prefix + labelText + valueText, width, "");
			lines.push(isSelected && this.theme.selectedRow ? this.theme.selectedRow(padLine(row, width)) : row);
		}

		if (showPosition) lines.push(this.theme.hint(position));

		if (details > 0) {
			if (spare > 0) lines.push("");
			const start = this.detailPages > 1 ? this.detailPage * details : 0;
			for (let row = start; row < start + details; row++) {
				const line = description[row];
				lines.push(line === undefined ? "" : this.theme.description(gutter + truncateToWidth(line, available, "")));
			}
		}

		return this.addHintLine(lines, width, budget);
	}

	handleInput(data: string): void {
		// If submenu is active, delegate all input to it
		// The submenu's onCancel (triggered by escape) will call done() which closes it
		if (this.submenu) {
			this.submenu.component?.handleInput?.(data);
			return;
		}

		// Main list input handling
		const kb = getKeybindings();
		const displayItems = this.displayItems;
		const { hasActiveSearchQuery } = this;
		const index = listNavigationIndex(data, this.selectedIndex, displayItems.length, this.pageRows, kb);
		if (index !== undefined) {
			if (index !== this.selectedIndex) this.detailPage = 0;
			this.selectedIndex = index;
		} else if (kb.matches(data, "tui.select.confirm") || (data === " " && !hasActiveSearchQuery)) {
			this.activateItem();
		} else if (kb.matches(data, "tui.select.cancel")) {
			this.onCancel();
		} else if (this.detailPages > 1 && kb.matches(data, "tui.input.tab")) {
			this.detailPage = (this.detailPage + 1) % this.detailPages;
		} else if (this.searchEnabled && this.searchInput) {
			const sanitized = hasActiveSearchQuery ? data : data.replace(/ /g, "");
			if (!sanitized) {
				return;
			}
			this.searchInput.handleInput(sanitized);
			this.applyFilter(this.searchInput.getValue());
		}
	}

	private activateItem(): void {
		const item = this.displayItems[this.selectedIndex];
		if (!item) return;
		this.detailPage = 0;

		if (item.submenu) {
			const menu: { component?: Component } = {};
			this.submenu = menu;
			const done = (selectedValue?: string) => {
				if (this.submenu !== menu) return;
				this.closeSubmenu();
				if (selectedValue !== undefined) {
					item.currentValue = selectedValue;
					this.onChange(item.id, selectedValue);
				}
			};
			try {
				menu.component = item.submenu(item.currentValue, done);
				this.syncFocus();
			} catch (error) {
				if (this.submenu === menu) this.closeSubmenu();
				throw error;
			}
		} else if (item.values && item.values.length > 0) {
			// Cycle through values
			const currentIndex = item.values.indexOf(item.currentValue);
			const nextIndex = (currentIndex + 1) % item.values.length;
			const newValue = item.values[nextIndex];
			item.currentValue = newValue;
			this.onChange(item.id, newValue);
		}
	}

	private applyFilter(query: string): void {
		this.filteredItems = fuzzyFilter(this.items, query, (item) => item.label);
		this.selectedIndex = 0;
		this.detailPage = 0;
	}

	private hintLine(text: string, width: number): string {
		return truncateToWidth(this.theme.hint(`  ${text}`), width);
	}

	private addHintLine(lines: string[], width: number, budget: number): string[] {
		if (lines.length >= budget) return lines;
		const keys = getKeybindings();
		const primary = (action: "tui.select.confirm" | "tui.select.cancel" | "tui.input.tab") => {
			const key = keys.getKeys(action)[0];
			return key === "enter" ? "Enter" : key === "escape" ? "Esc" : key === "tab" ? "Tab" : (key ?? "");
		};
		const confirm = this.displayItems.length ? primary("tui.select.confirm") : "";
		const cancel = primary("tui.select.cancel");
		const allowSpace = this.displayItems.length > 0 && (!this.hasActiveSearchQuery || confirm === "space");
		const hint = (search: boolean) =>
			libraryText().settingsHint(search, confirm === "space" ? "" : confirm, cancel, allowSpace);
		const compact = [confirm || (allowSpace && "space"), cancel].filter(Boolean).join("  ");
		const details =
			this.detailPages > 1 ? `${primary("tui.input.tab")} ${this.detailPage + 1}/${this.detailPages}` : "";
		const fit = [hint(this.searchEnabled), hint(false), compact, cancel]
			.map((action) => [details, action].filter(Boolean).join("  "))
			.find((text) => visibleWidth(text) <= width - 2);
		if (lines.length + 1 < budget) lines.push("");
		lines.push(
			fit ? this.hintLine(fit, width) : this.theme.hint(truncateToWidth(details || cancel || confirm, width, "")),
		);
		return lines;
	}
}
