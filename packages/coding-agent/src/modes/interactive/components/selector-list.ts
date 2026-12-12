import {
	type CenteredVisibleRange,
	Container,
	type Focusable,
	fuzzyFilter,
	getCenteredVisibleRange,
	getKeybindings,
	Input,
	Key,
	matchesKey,
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
	Spacer,
	Text,
	type TUI,
	truncateToWidth,
} from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { keyHint, rawKeyHint } from "../../../presentation/keybinding-hints.ts";
import { getSelectListTheme, theme } from "../../../presentation/theme-model.ts";
import { CountdownTimer } from "./countdown-timer.ts";
import { DynamicBorder } from "./dynamic-border.ts";

const COMPACT_SELECTOR_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 12,
	maxPrimaryColumnWidth: 32,
};

export type SelectorVisibleRange = CenteredVisibleRange;
export { getCenteredVisibleRange };

type SelectorKeybindings = ReturnType<typeof getKeybindings>;

function choiceRow(selected: boolean, label: string, enabled?: boolean): string {
	const prefix = selected ? theme.fg("accent", "→ ") : "  ";
	const mark = enabled === undefined ? "" : enabled ? theme.fg("success", " ✓") : theme.fg("dim", " ✗");
	return prefix + label + mark;
}

export function clampSelectorIndex(selectedIndex: number, itemCount: number): number {
	return itemCount <= 0 ? 0 : Math.max(0, Math.min(selectedIndex, itemCount - 1));
}

export class SelectorListState<T> {
	items: T[] = [];
	selectedIndex = 0;
	private readonly onChange: (() => void) | undefined;

	constructor(onChange?: () => void) {
		this.onChange = onChange;
	}

	refresh(items: T[], preferred?: (item: T) => boolean): void {
		this.items = items;
		const index = preferred ? items.findIndex(preferred) : -1;
		this.selectedIndex = index >= 0 ? index : clampSelectorIndex(this.selectedIndex, items.length);
		this.onChange?.();
	}

	get selected(): T | undefined {
		return this.items[this.selectedIndex];
	}

	handleNavigation(
		data: string,
		mode: "wrap" | "clamp",
		kb: SelectorKeybindings = getKeybindings(),
		viKeys = false,
	): boolean {
		const direction =
			kb.matches(data, "tui.select.up") || (viKeys && data === "k")
				? -1
				: kb.matches(data, "tui.select.down") || (viKeys && data === "j")
					? 1
					: 0;
		if (!direction) return false;
		const count = this.items.length;
		if (count) {
			const index = clampSelectorIndex(this.selectedIndex, count) + direction;
			this.selectedIndex = mode === "wrap" ? (index + count) % count : clampSelectorIndex(index, count);
			this.onChange?.();
		}
		return true;
	}

	static mountChoices<T>(
		parent: Container,
		options: {
			items: T[];
			current?: T;
			label: (value: T) => string;
			confirmLabel: string;
			onSelect: (value: T) => void;
			onCancel: () => void;
		},
	): (data: string) => void {
		const rows = new Container();
		const state = new SelectorListState<T>(draw);
		parent.addChild(rows);
		parent.addChild(new SelectorNavigationFooter(options.confirmLabel));
		function draw(): void {
			rows.clear();
			for (const [index, value] of state.items.entries()) {
				const selected = index === state.selectedIndex;
				const label = theme.fg(selected ? "accent" : "text", options.label(value));
				rows.addChild(new Text(choiceRow(selected, label, value === options.current || undefined), 1, 0));
			}
		}
		state.refresh(options.items, options.current === undefined ? undefined : (value) => value === options.current);
		return (data) => state.handleChoiceInput(data, options.onSelect, options.onCancel);
	}

	handleChoiceInput(data: string, onSelect: (value: T) => void, onCancel: () => void): void {
		const kb = getKeybindings();
		if (this.handleNavigation(data, "clamp", kb, true)) return;
		if (kb.matches(data, "tui.select.confirm") || data === "\n") {
			if (this.selected !== undefined) onSelect(this.selected);
		} else if (kb.matches(data, "tui.select.cancel")) onCancel();
	}

	visitVisible(maxVisible: number, visit: (item: T, index: number, selected: boolean) => void): SelectorVisibleRange {
		const range = getCenteredVisibleRange(this.selectedIndex, this.items.length, maxVisible);
		for (let index = range.startIndex; index < range.endIndex; index++) {
			visit(this.items[index]!, index, index === this.selectedIndex);
		}
		return range;
	}

	getScrollText(range: SelectorVisibleRange, width?: number): string | undefined {
		if (range.startIndex === 0 && range.endIndex >= this.items.length) return undefined;
		const text = `  (${this.selectedIndex + 1}/${this.items.length})`;
		return theme.fg("muted", width === undefined ? text : truncateToWidth(text, width, ""));
	}

	appendScrollInfo(container: Container, range: SelectorVisibleRange): void {
		const scrollText = this.getScrollText(range);
		if (scrollText) container.addChild(new Text(scrollText, 0, 0));
	}
}

export function formatDirtySelectorFooter(parts: string[], dirty: boolean): string {
	const text = parts.join(" · ");
	return dirty
		? theme.fg("dim", `  ${text} `) + theme.fg("warning", interfaceText().selectors.shared.unsaved)
		: theme.fg("dim", `  ${text}`);
}

export abstract class SearchableListSurface extends Container implements Focusable {
	protected readonly searchInput = new Input();
	protected readonly listContainer = new Container();

	get focused(): boolean {
		return this.searchInput.focused;
	}

	set focused(value: boolean) {
		this.searchInput.focused = value;
	}

	getSearchInput(): Input {
		return this.searchInput;
	}

	protected filterItems<T>(items: T[], getText: (item: T) => string): T[] {
		const query = this.searchInput.getValue();
		return query ? fuzzyFilter(items, query, getText) : items;
	}

	protected mountSearch(initialValue?: string): void {
		this.addChild(new Spacer(1));
		if (initialValue) this.searchInput.setValue(initialValue);
		const surface = new Container();
		surface.addChild(this.searchInput);
		surface.addChild(new Spacer(1));
		surface.addChild(this.listContainer);
		this.addChild(surface);
	}

	protected appendDetail(detail: string): void {
		this.listContainer.addChild(new Spacer(1));
		this.listContainer.addChild(new Text(theme.fg("muted", detail), 0, 0));
	}

	protected appendToggleRow(selected: boolean, label: string, enabled: boolean | undefined): void {
		this.listContainer.addChild(new Text(choiceRow(selected, label, enabled), 0, 0));
	}

	protected handleClear(data: string, onClear: () => void, onCancel: () => void): boolean {
		if (!matchesKey(data, Key.ctrl("c"))) return false;
		if (this.searchInput.getValue()) {
			this.searchInput.setValue("");
			onClear();
		} else onCancel();
		return true;
	}
}

interface SelectorOptions {
	items: SelectItem[];
	maxVisible?: number;
	currentValue?: string;
	initialSelectedIndex?: number;
	layout?: SelectListLayoutOptions;
	onSelect: (value: string) => void;
	onCancel: () => void;
	onSelectionChange?: (value: string) => void;
}

export function createSelectorList(options: SelectorOptions): SelectList {
	const { items, currentValue, initialSelectedIndex, onSelectionChange } = options;
	const list = new SelectList(
		items,
		options.maxVisible ?? Math.min(items.length, 10),
		getSelectListTheme(),
		options.layout ?? COMPACT_SELECTOR_LIST_LAYOUT,
	);
	const index =
		initialSelectedIndex ??
		(currentValue === undefined ? -1 : items.findIndex((item) => item.value === currentValue));
	if (index !== -1) list.setSelectedIndex(index);
	list.onSelect = (item) => options.onSelect(item.value);
	list.onCancel = options.onCancel;
	if (onSelectionChange) list.onSelectionChange = (item) => onSelectionChange(item.value);
	return list;
}

export function handleSelectorFilterInput(data: string, search: Input, list: SelectList, kb = getKeybindings()): void {
	if (
		kb.matches(data, "tui.select.up") ||
		kb.matches(data, "tui.select.down") ||
		kb.matches(data, "tui.select.confirm") ||
		kb.matches(data, "tui.select.cancel")
	) {
		list.handleInput(data);
		return;
	}
	search.handleInput(data);
	list.setFilter(search.getValue());
}

export interface BorderedSelectListOptions extends SelectorOptions {
	heading?: readonly string[];
}

export class BorderedSelectListComponent extends Container {
	private readonly selectList: SelectList;

	constructor(options: BorderedSelectListOptions) {
		super();
		this.addChild(new DynamicBorder());
		for (const line of options.heading ?? []) this.addChild(new Text(line, 1, 0));
		this.selectList = createSelectorList(options);
		this.addChild(this.selectList);
		this.addChild(new DynamicBorder());
	}

	handleInput(data: string): void {
		this.selectList.handleInput(data);
	}

	getSelectList(): SelectList {
		return this.selectList;
	}
}

export function mountSelectorHeading(
	parent: Container,
	kind: "input" | "select",
	title: string,
	onCancel: () => void,
	opts?: { timeout?: number; tui?: TUI; sensitive?: boolean },
	subtitle?: string,
): CountdownTimer | undefined {
	parent.addChild(new DynamicBorder());
	parent.addChild(new Spacer(1));
	const style = (text: string) => theme.fg("accent", kind === "select" ? theme.bold(text) : text);
	const heading = new Text(style(title), 1, 0);
	parent.addChild(heading);
	if (subtitle !== undefined) parent.addChild(new Text(theme.fg("muted", subtitle), 1, 0));
	parent.addChild(new Spacer(1));
	if (kind === "input" && opts?.sensitive) {
		parent.addChild(new Text(theme.fg("muted", interfaceText().selectors.extension.hiddenInput), 1, 0));
		parent.addChild(new Spacer(1));
	}
	if (opts?.timeout && opts.timeout > 0 && opts.tui)
		return new CountdownTimer(opts.timeout, opts.tui, (s) => heading.setText(style(`${title} (${s}s)`)), onCancel);
	return undefined;
}

export class SelectorHeading extends Container {
	constructor(title: string, description: string) {
		super();
		this.addChild(new Text(theme.bold(theme.fg("accent", title)), 0, 0));
		if (description) {
			this.addChild(new Spacer(1));
			this.addChild(new Text(theme.fg("muted", description), 0, 0));
		}
		this.addChild(new Spacer(1));
	}
}

/** Extension callers can open empty history selectors directly. Let their empty state render before cancelling. */
export function finishHistorySelector(parent: Container, count: number, onCancel: () => void): void {
	parent.addChild(new Spacer(1));
	parent.addChild(new DynamicBorder());
	if (count === 0) setTimeout(() => onCancel(), 100);
}

export class SelectorNavigationFooter extends Container {
	constructor(confirmLabel: string) {
		super();
		const text = interfaceText().selectors.shared;
		this.addChild(new Spacer(1));
		this.addChild(
			new Text(
				rawKeyHint("↑↓", text.navigate) +
					"  " +
					keyHint("tui.select.confirm", confirmLabel) +
					"  " +
					keyHint("tui.select.cancel", text.cancel),
				1,
				0,
			),
		);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());
	}
}

export function mountSelectorStatusFooter(parent: Container, descriptionText?: Text): Text {
	const footer = new Container();
	if (descriptionText) {
		footer.addChild(new Spacer(1));
		footer.addChild(descriptionText);
	}
	footer.addChild(new Spacer(1));
	const status = new Text("", 0, 0);
	footer.addChild(status);
	footer.addChild(new DynamicBorder());
	parent.addChild(footer);
	return status;
}
