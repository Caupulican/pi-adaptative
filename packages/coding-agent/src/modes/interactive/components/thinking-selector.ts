import {
	Container,
	type Focusable,
	getKeybindings,
	type SelectItem,
	type SelectList,
	Spacer,
	Text,
} from "@caupulican/pi-tui";
import type { ThinkingLevel } from "../../../kernel/index.ts";
import { formatSelectorActionHints } from "../../../presentation/keybinding-hints.ts";
import { thinkingLevelOption } from "../thinking-level-descriptions.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { createSelectorList } from "./selector-list.ts";

/**
 * Component that renders a thinking level selector with borders and default-setting support
 */
export class ThinkingSelectorComponent extends Container implements Focusable {
	private selectList: SelectList;
	private onSelectAsDefaultCallback?: (level: ThinkingLevel) => void;
	focused: boolean = false;

	getSelectList(): SelectList {
		return this.selectList;
	}

	constructor(
		currentLevel: ThinkingLevel,
		availableLevels: ThinkingLevel[],
		onSelect: (level: ThinkingLevel) => void,
		onCancel: () => void,
		onSelectAsDefault?: (level: ThinkingLevel) => void,
	) {
		super();
		this.onSelectAsDefaultCallback = onSelectAsDefault;
		const items: SelectItem[] = availableLevels.map(thinkingLevelOption);

		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));
		this.selectList = createSelectorList({
			items,
			maxVisible: items.length,
			layout: {},
			currentValue: currentLevel,
			onSelect: (value) => onSelect(value as ThinkingLevel),
			onCancel,
		});
		this.addChild(this.selectList);
		this.addChild(new Spacer(1));
		this.addChild(new Text(formatSelectorActionHints(Boolean(onSelectAsDefault)), 1, 0));
		this.addChild(new DynamicBorder());
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (this.onSelectAsDefaultCallback && kb.matches(data, "app.models.save")) {
			const selectedItem = this.selectList.getSelectedItem();
			if (selectedItem) {
				this.onSelectAsDefaultCallback(selectedItem.value as ThinkingLevel);
				return;
			}
		}
		this.selectList.handleInput(data);
	}
}
