import { type Focusable, getKeybindings, Spacer, Text } from "@caupulican/pi-tui";
import type { ThinkingLevel } from "../../../kernel/index.ts";
import { formatSelectorActionHints } from "../../../presentation/keybinding-hints.ts";
import { thinkingLevelOption } from "../thinking-level-descriptions.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { SelectListSurface } from "./selector-list.ts";

/**
 * Component that renders a thinking level selector with borders and default-setting support
 */
export class ThinkingSelectorComponent extends SelectListSurface implements Focusable {
	private onSelectAsDefaultCallback?: (level: ThinkingLevel) => void;
	focused: boolean = false;

	constructor(
		currentLevel: ThinkingLevel,
		availableLevels: ThinkingLevel[],
		onSelect: (level: ThinkingLevel) => void,
		onCancel: () => void,
		onSelectAsDefault?: (level: ThinkingLevel) => void,
	) {
		super({
			items: availableLevels.map(thinkingLevelOption),
			maxVisible: availableLevels.length,
			layout: {},
			currentValue: currentLevel,
			onSelect: (value) => onSelect(value as ThinkingLevel),
			onCancel,
		});
		this.onSelectAsDefaultCallback = onSelectAsDefault;
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));
		this.addChild(this.selectList);
		this.addChild(new Spacer(1));
		this.addChild(new Text(formatSelectorActionHints(Boolean(onSelectAsDefault)), 1, 0));
		this.addChild(new DynamicBorder());
	}

	override handleInput(data: string): void {
		const kb = getKeybindings();
		if (this.onSelectAsDefaultCallback && kb.matches(data, "app.models.save")) {
			const selectedItem = this.selectList.getSelectedItem();
			if (selectedItem) {
				this.onSelectAsDefaultCallback(selectedItem.value as ThinkingLevel);
				return;
			}
		}
		super.handleInput(data);
	}
}
