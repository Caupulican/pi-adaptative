import {
	type CenteredVisibleRange,
	Container,
	type Focusable,
	fuzzyFilter,
	getCenteredVisibleRange,
	getKeybindings,
	Input,
	Key,
	listNavigationIndex,
	listPositionText,
	matchesKey,
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
	Spacer,
	Text,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { formatKeyText, rawKeyHint } from "../../../presentation/keybinding-hints.ts";
import { getSelectListTheme, getSettingsListTheme, theme } from "../../../presentation/theme-model.ts";
import { CountdownTimer } from "./countdown-timer.ts";
import { DynamicBorder } from "./dynamic-border.ts";

const COMPACT_SELECTOR_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 12,
	maxPrimaryColumnWidth: 32,
};
const DEFAULT_VISIBLE_CHOICES = 10;

/** The mounted choices own their paging range in both full and compact dialogs. */
export abstract class ChoiceSelectorSurface extends Container {
	private readonly choiceRows = new Container();
	private footer!: SelectorNavigationFooter;
	private setBudget!: (count: number) => void;

	protected mountChoices<T>(options: {
		items: T[];
		current?: T;
		label: (value: T) => string;
		confirmLabel: string;
		onSelect: (value: T) => void;
		onCancel: () => void;
	}): (data: string) => void {
		const rows = this.choiceRows;
		const state = new SelectorListState<T>(draw);
		this.addChild(rows);
		this.footer = new SelectorNavigationFooter(options.confirmLabel);
		this.addChild(this.footer);
		let visibleRows = DEFAULT_VISIBLE_CHOICES;
		function draw(available = visibleRows): void {
			visibleRows = available;
			rows.clear();
			const range = state.visitVisible(Math.min(DEFAULT_VISIBLE_CHOICES, available), (value, _index, selected) => {
				const label = theme.fg(selected ? "accent" : "text", options.label(value));
				rows.addChild(choiceRow(selected, label, value === options.current || undefined));
			});
			state.appendScrollInfo(rows, range);
		}
		this.setBudget = (count) => {
			if (visibleRows !== count) draw(count);
		};
		state.refresh(options.items, options.current === undefined ? undefined : (value) => value === options.current);
		return (data) => state.handleChoiceInput(data, options.onSelect, options.onCancel);
	}

	override render(width: number): string[] {
		this.setBudget(DEFAULT_VISIBLE_CHOICES);
		return super.render(width);
	}

	protected compactHeading(width: number): string[] {
		return (
			this.children
				.find((child) => child instanceof Text)
				?.render(width)
				.slice(0, 1) ?? []
		);
	}

	renderInViewport(width: number, height: number): string[] {
		const heading = height > 1 ? this.compactHeading(width) : [];
		const footer = height > heading.length + 1 ? this.footer.renderHint(width) : [];
		const available = Math.max(1, height - heading.length - footer.length);
		this.setBudget(Math.min(available, DEFAULT_VISIBLE_CHOICES));
		return [...heading, ...compactChoiceRows(this.choiceRows, width, available), ...footer].slice(0, height);
	}
}

function compactChoiceRows(rows: Container, width: number, available: number): string[] {
	return rows.children.slice(0, available).flatMap((child) => child.render(width).slice(0, 1));
}

export type SelectorVisibleRange = CenteredVisibleRange;
export { getCenteredVisibleRange };

type SelectorKeybindings = ReturnType<typeof getKeybindings>;

/** History menus keep the same cursor gutter and leave room for content in deep branches. */
export function historyChoicePrefix(selected: boolean, width: number, branch = ""): string {
	const cursor = truncateToWidth("› ", width, "");
	const lead = selected ? theme.fg("accent", cursor) : " ".repeat(visibleWidth(cursor));
	return branch ? lead + theme.fg("dim", truncateToWidth(branch, Math.floor(width / 3), "…")) : lead;
}

function choiceRow(selected: boolean, label: string, enabled?: boolean): Text {
	const style = getSettingsListTheme();
	const prefix = selected ? style.cursor : " ".repeat(visibleWidth(style.cursor));
	const mark = enabled === undefined ? "" : enabled ? theme.fg("success", " ✓") : theme.fg("dim", " ✗");
	return new Text(prefix + label + mark, 0, 0, selected ? style.selectedRow : undefined);
}

export function clampSelectorIndex(selectedIndex: number, itemCount: number): number {
	return itemCount <= 0 ? 0 : Math.max(0, Math.min(selectedIndex, itemCount - 1));
}

export class SelectorListState<T> {
	items: T[] = [];
	selectedIndex = 0;
	private pageRows = DEFAULT_VISIBLE_CHOICES;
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
		const index = listNavigationIndex(data, this.selectedIndex, this.items.length, this.pageRows, kb, mode, viKeys);
		if (index === undefined) return false;
		if (index !== this.selectedIndex) {
			this.selectedIndex = index;
			this.onChange?.();
		}
		return true;
	}

	handleChoiceInput(data: string, onSelect: (value: T) => void, onCancel: () => void): void {
		const kb = getKeybindings();
		if (this.handleNavigation(data, "clamp", kb, true)) return;
		if (kb.matches(data, "tui.select.confirm") || data === "\n") {
			if (this.selected !== undefined) onSelect(this.selected);
		} else if (kb.matches(data, "tui.select.cancel")) onCancel();
	}

	visitVisible(maxVisible: number, visit: (item: T, index: number, selected: boolean) => void): SelectorVisibleRange {
		this.pageRows = maxVisible;
		const range = getCenteredVisibleRange(this.selectedIndex, this.items.length, maxVisible);
		for (let index = range.startIndex; index < range.endIndex; index++) {
			visit(this.items[index]!, index, index === this.selectedIndex);
		}
		return range;
	}

	getScrollText(range: SelectorVisibleRange, width?: number): string | undefined {
		const position = listPositionText(range, this.selectedIndex, this.items.length, width);
		return position ? theme.fg("muted", position) : undefined;
	}

	appendScrollInfo(container: Container, range: SelectorVisibleRange): void {
		if (!listPositionText(range, this.selectedIndex, this.items.length)) return;
		container.addChild({
			invalidate() {},
			render: (width) => {
				const position = this.getScrollText(range, width);
				return position ? [position] : [];
			},
		});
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
	private choiceBudget = Number.POSITIVE_INFINITY;
	private searchSurface: Container | undefined;

	protected abstract updateList(): void;

	private setChoiceBudget(count: number): void {
		if (this.choiceBudget === count) return;
		this.choiceBudget = count;
		this.updateList();
	}

	protected renderChoices<T>(
		state: SelectorListState<T>,
		maximum: number,
		visit: (item: T, index: number, selected: boolean) => void,
	): void {
		const range = state.visitVisible(Math.max(1, Math.min(maximum, this.choiceBudget)), visit);
		state.appendScrollInfo(this.listContainer, range);
	}

	override render(width: number): string[] {
		this.setChoiceBudget(Number.POSITIVE_INFINITY);
		return super.render(width);
	}

	renderInViewport(width: number, height: number): string[] {
		const search = height >= 2 ? this.searchInput.render(width).slice(0, 1) : [];
		const before = this.children.slice(0, this.children.indexOf(this.searchSurface!));
		const heading =
			height >= 4
				? before
						.filter((child) => !(child instanceof Spacer) && !(child instanceof DynamicBorder))
						.flatMap((child) => child.render(width).slice(0, 1))
						.slice(0, 1)
				: [];
		const after = this.children.slice(this.children.indexOf(this.searchSurface!) + 1);
		const footer =
			height >= 4
				? after
						.filter((child) => !(child instanceof Spacer) && !(child instanceof DynamicBorder))
						.flatMap((child) => child.render(width).slice(0, 1))
						.slice(-1)
				: [];
		const available = Math.max(1, height - search.length - heading.length - footer.length);
		this.setChoiceBudget(available);
		const choices = compactChoiceRows(this.listContainer, width, available);
		return [...heading, ...search, ...choices, ...footer].slice(0, height);
	}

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
		this.searchSurface = surface;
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
		this.listContainer.addChild(choiceRow(selected, label, enabled));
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
		options.maxVisible ?? Math.min(items.length, DEFAULT_VISIBLE_CHOICES),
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
	if (list.handleNavigation(data, kb)) return;
	if (kb.matches(data, "tui.select.confirm") || kb.matches(data, "tui.select.cancel")) {
		list.handleInput(data);
		return;
	}
	search.handleInput(data);
	list.setFilter(search.getValue());
}

export interface BorderedSelectListOptions extends SelectorOptions {
	heading?: readonly string[];
}

/** Selectors with a header and optional action footer share the same compact row budget. */
export abstract class SelectListSurface extends Container {
	protected readonly selectList: SelectList;

	protected constructor(options: SelectorOptions) {
		super();
		this.selectList = createSelectorList(options);
	}

	renderInViewport(width: number, height: number): string[] {
		const heading: string[] = [];
		const budget = height < 3 ? 0 : Math.max(1, height - 3);
		for (const child of this.children) {
			if (heading.length >= budget || child === this.selectList) break;
			if (child instanceof Text) heading.push(...child.render(width).slice(0, budget - heading.length));
		}
		return [...heading, ...this.selectList.renderInViewport(width, height - heading.length)];
	}

	handleInput(data: string): void {
		this.selectList.handleInput(data);
	}

	getSelectList(): SelectList {
		return this.selectList;
	}
}

export class BorderedSelectListComponent extends SelectListSurface {
	constructor(options: BorderedSelectListOptions) {
		super(options);
		this.addChild(new DynamicBorder());
		for (const line of options.heading ?? []) this.addChild(new Text(line, 1, 0));
		this.addChild(this.selectList);
		this.addChild(new DynamicBorder());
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
	private readonly hint: { render(width: number): string[] };

	renderHint(width: number): string[] {
		return this.hint.render(width);
	}
	constructor(confirmLabel: string) {
		super();
		this.addChild(new Spacer(1));
		const hint = {
			invalidate() {},
			render(width: number) {
				const text = interfaceText().selectors.shared;
				const bindings = getKeybindings();
				const key = (action: Parameters<SelectorKeybindings["getKeys"]>[0]) =>
					formatKeyText(bindings.getKeys(action)[0] ?? "");
				const move = [key("tui.select.up"), key("tui.select.down")].filter(Boolean).join("/");
				const confirm = key("tui.select.confirm");
				const cancel = key("tui.select.cancel");
				const actions = [confirm && rawKeyHint(confirm, confirmLabel), cancel && rawKeyHint(cancel, text.cancel)]
					.filter(Boolean)
					.join("  ");
				const full = [move && rawKeyHint(move, text.navigate), actions].filter(Boolean).join("  ");
				const compact = [confirm, cancel].filter(Boolean).join("  ");
				const hint = [full, actions, theme.fg("muted", compact)].find((line) => visibleWidth(line) <= width - 2);
				return [hint ? ` ${hint}` : truncateToWidth(cancel || confirm, width, "")];
			},
		};
		this.hint = hint;
		this.addChild(hint);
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
