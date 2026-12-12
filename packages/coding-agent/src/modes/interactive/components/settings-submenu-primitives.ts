/**
 * Shared terminal settings submenu primitives (`SelectSubmenu`, `TextInputSubmenu`, `ModelSelectionSubmenu`,
 * `SettingsListSubmenu`) reused by `/settings` and its extracted submenu modules.
 */

import {
	Container,
	getKeybindings,
	Input,
	type SelectItem,
	type SelectList,
	type SettingItem,
	SettingsList,
	Spacer,
	Text,
} from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { DEFAULT_AUTO_LEARN_SETTINGS } from "../../../core/learning/auto-learn-settings.ts";
import type { SettingsScope } from "../../../core/settings/settings-schema.ts";
import { getSettingsListTheme, theme } from "../../../presentation/theme-model.ts";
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

export function mountModelSearch(parent: Container, title: string, description: string): Input {
	parent.addChild(new SelectorHeading(title, description));
	const search = new Input();
	search.focused = true;
	parent.addChild(search);
	parent.addChild(new Spacer(1));
	return search;
}

export function mountSettingsControl(parent: Container, control: Input | SelectList, hint: string): void {
	parent.addChild(control);
	parent.addChild(new Spacer(1));
	parent.addChild(new Text(theme.fg("dim", `  ${hint}`), 0, 0));
}

export class TextInputSubmenu extends Container {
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
		this.input.onSubmit = onSubmit;
		this.input.onEscape = onCancel;
		mountSettingsControl(this, this.input, screenText().hints.textInput(emptyHint));
	}

	handleInput(data: string): void {
		this.input.handleInput(data);
	}
}

export class ModelSelectionSubmenu extends Container {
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

		this.searchInput = mountModelSearch(this, labels.title, labels.description);

		// Scope defaults and ranked candidates keep their first position. A missing saved
		// model must remain selected, even after the catalogue changes or the picker reopens.
		const items: SelectItem[] = [];
		const seen = new Set([AUTO_LEARN_CUSTOM_MODEL_VALUE]);
		for (const option of options) {
			if (seen.has(option.value)) continue;
			seen.add(option.value);
			items.push(option);
		}
		const text = screenText().modelPicker;
		if (currentValue && !seen.has(currentValue)) {
			items.push({ value: currentValue, label: currentValue, description: text.customSetting });
		}
		items.push({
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
							this.customInput = null;
						},
						labels.customEmptyHint,
					);
					return;
				}
				onSelect(value);
			},
		});
		mountSettingsControl(this, this.selectList, screenText().hints.filterAndSelect);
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

	invalidate(): void {
		super.invalidate();
		this.customInput?.invalidate?.();
	}
}

export class SettingsListSubmenu extends Container {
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
		this.addChild(this.settingsList);
	}

	handleInput(data: string): void {
		this.settingsList.handleInput(data);
	}
}

export class SelectSubmenu extends Container {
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
