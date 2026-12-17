/**
 * Shared terminal settings submenu primitives (`SelectSubmenu`, `TextInputSubmenu`, `ModelSelectionSubmenu`,
 * `SettingsListSubmenu`) reused by `/settings` and its extracted submenu modules.
 */

import {
	Container,
	type Focusable,
	getKeybindings,
	Input,
	type SelectItem,
	SelectList,
	type SettingItem,
	SettingsList,
	Spacer,
	Text,
	truncateToWidth,
} from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { DEFAULT_AUTO_LEARN_SETTINGS } from "../../../core/learning/auto-learn-settings.ts";
import type { SettingsScope } from "../../../core/settings/settings-schema.ts";
import { modelOrder } from "../../../presentation/model-catalog.ts";
import { getSettingsListTheme, theme } from "../../../presentation/theme-model.ts";
import { modelOptionsWithSaved } from "../model-picker-options.ts";
import { createSelectorList, handleSelectorFilterInput, SelectorHeading } from "./selector-list.ts";
import { normalizeOptionalString } from "./settings-value-text.ts";

const AUTO_LEARN_CUSTOM_MODEL_VALUE = "__custom_auto_learn_model__";

/**
 * The settings screen's words. A row stores and saves a machine value and reads the label for it here when
 * the row is drawn, so a change of language needs no restart.
 */
export function screenText() {
	return interfaceText().settingsScreen;
}

/** Operator-facing name of a persistence scope. */
export function scopeLabel(scope: SettingsScope | undefined): string {
	return screenText().scopes[scope ?? "global"];
}

export function mountModelSearch(parent: Container, title: string, description: string, list: SelectList): Input {
	parent.addChild(new SelectorHeading(title, description));
	const search = new Input();
	search.focused = true;
	parent.addChild(search);
	parent.addChild(new Spacer(1));
	list.compareMatches = modelOrder((item) => item.value);
	mountSettingsControl(parent, list, screenText().hints.filterAndSelect);
	return search;
}

export function mountSettingsControl(parent: Container, control: Input | SelectList, hint: string): void {
	parent.addChild(control);
	parent.addChild(new Spacer(1));
	parent.addChild(new Text(theme.fg("dim", `  ${hint}`), 0, 0));
}

/** A settings screen can replace its control while the host retains focus on the outer list. */
abstract class SettingsSubmenu extends Container implements Focusable {
	private target?: Focusable;

	get focused(): boolean {
		return this.target?.focused ?? false;
	}

	set focused(value: boolean) {
		if (this.target) this.target.focused = value;
	}

	protected focusControl(target: Focusable): void {
		if (this.target) {
			target.focused = this.target.focused;
			this.target.focused = false;
		}
		this.target = target;
	}

	renderInViewport(width: number, height: number): string[] {
		const list = this.children.find((child) => child instanceof SettingsList || child instanceof SelectList);
		const input = this.children.find((child) => child instanceof Input);
		const rows = Math.max(1, height);
		const search =
			input && (!list || rows > 1)
				? input.render(width).map((line) => truncateToWidth(line, width, "", false, true))
				: [];
		const room = rows - search.length - (list instanceof SettingsList ? Math.min(3, rows) : Number(Boolean(list)));
		const help = room > 0 ? this.children.find((child) => child instanceof Text)?.render(width) : undefined;
		const footer = help?.length ? [truncateToWidth(help.join(" "), width, "…")] : [];
		const heading = this.children.find((child) => child instanceof SelectorHeading);
		const title =
			heading
				?.render(width)
				.filter((line) => line.trim())
				.slice(0, room - footer.length) ?? [];
		const controls = list?.renderInViewport(width, rows - title.length - search.length - footer.length) ?? [];
		return [...title, ...search, ...controls, ...footer];
	}
}

export class TextInputSubmenu extends SettingsSubmenu {
	private input: Input;

	constructor(
		title: string,
		description: string,
		currentValue: string,
		onSubmit: (value: string) => void,
		onCancel: () => void,
		emptyHint = screenText().hints.emptyClearsSetting,
	) {
		super();

		this.addChild(new SelectorHeading(title, description));

		this.input = new Input();
		this.input.setValue(currentValue);
		this.input.focused = true;
		this.focusControl(this.input);
		this.input.onSubmit = onSubmit;
		this.input.onEscape = onCancel;
		mountSettingsControl(this, this.input, screenText().hints.textInput(emptyHint));
	}

	handleInput(data: string): void {
		this.input.handleInput(data);
	}
}

export class ModelSelectionSubmenu extends SettingsSubmenu {
	private searchInput: Input;
	private selectList: SelectList;
	private customInput: TextInputSubmenu | null = null;

	constructor(
		options: SelectItem[],
		currentValue: string,
		onSelect: (value: string) => void,
		onCancel: () => void,
		labels: {
			title: string;
			description: string;
			customTitle: string;
			customDescription: string;
			customEmptyHint: string;
			customEmptyValue: string | undefined;
			manualDescription?: string;
		} = {
			...screenText().modelPicker.autoLearn,
			customEmptyValue: DEFAULT_AUTO_LEARN_SETTINGS.model,
		},
	) {
		super();

		const text = screenText().modelPicker;
		const items = modelOptionsWithSaved(options, currentValue, text.customSetting, {
			value: AUTO_LEARN_CUSTOM_MODEL_VALUE,
			label: text.manualOption,
			description: labels.manualDescription ?? text.manualOptionDescription,
		});
		this.selectList = createSelectorList({
			items,
			currentValue,
			onCancel,
			onSelect: (value) => {
				if (value === AUTO_LEARN_CUSTOM_MODEL_VALUE) {
					this.customInput = new TextInputSubmenu(
						labels.customTitle,
						labels.customDescription,
						currentValue === labels.customEmptyValue ? "" : currentValue,
						(value) => {
							onSelect(normalizeOptionalString(value) ?? labels.customEmptyValue ?? "");
						},
						() => {
							this.focusControl(this.searchInput);
							this.customInput = null;
						},
						labels.customEmptyHint,
					);
					this.focusControl(this.customInput);
					return;
				}
				onSelect(value);
			},
		});
		this.searchInput = mountModelSearch(this, labels.title, labels.description, this.selectList);
		this.focusControl(this.searchInput);
	}

	handleInput(data: string): void {
		if (this.customInput) {
			this.customInput.handleInput(data);
			return;
		}

		handleSelectorFilterInput(data, this.searchInput, this.selectList);
	}

	render(width: number): string[] {
		return this.customInput ? this.customInput.render(width) : super.render(width);
	}

	override renderInViewport(width: number, height: number): string[] {
		return this.customInput?.renderInViewport(width, height) ?? super.renderInViewport(width, height);
	}

	invalidate(): void {
		super.invalidate();
		this.customInput?.invalidate?.();
	}
}

export class SettingsListSubmenu extends SettingsSubmenu {
	private settingsList!: SettingsList;

	protected mountSettingsList(
		items: SettingItem[],
		onChange: (id: string, newValue: string) => void,
		onCancel: () => void,
	): void {
		this.settingsList = new SettingsList(
			items,
			Math.min(items.length, 10),
			getSettingsListTheme(),
			onChange,
			onCancel,
		);
		this.focusControl(this.settingsList);
		this.addChild(this.settingsList);
	}

	handleInput(data: string): void {
		this.settingsList.handleInput(data);
	}
}

export class SelectSubmenu extends SettingsSubmenu {
	private selectList: SelectList;

	getSelectList(): SelectList {
		return this.selectList;
	}

	constructor(
		title: string,
		description: string,
		options: SelectItem[],
		currentValue: string,
		onSelect: (value: string) => void,
		onCancel: () => void,
		onSelectionChange?: (value: string) => void,
	) {
		super();

		this.addChild(new SelectorHeading(title, description));

		this.selectList = createSelectorList({ items: options, currentValue, onSelect, onCancel, onSelectionChange });
		mountSettingsControl(this, this.selectList, screenText().hints.select);
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "app.interrupt") || kb.matches(data, "app.clear")) {
			this.selectList.onCancel?.();
			return;
		}
		this.selectList.handleInput(data);
	}
}
