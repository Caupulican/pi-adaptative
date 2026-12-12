import { Container, type SelectItem, type SelectList, type SelectListLayoutOptions } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { createSelectorList, mountSelectorHeading, SelectorNavigationFooter } from "./selector-list.ts";

const USAGE_ACTION_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 20,
	maxPrimaryColumnWidth: 36,
};

export interface UsageActionSelectorOptions {
	title: string;
	subtitle?: string;
	items: SelectItem[];
	initialSelectedIndex?: number;
	onSelect: (value: string) => void;
	onCancel: () => void;
}

export class UsageActionSelectorComponent extends Container {
	private readonly selectList: SelectList;

	constructor(options: UsageActionSelectorOptions) {
		super();
		mountSelectorHeading(this, "select", options.title, options.onCancel, undefined, options.subtitle || undefined);

		this.selectList = createSelectorList({
			...options,
			maxVisible: Math.min(8, Math.max(2, options.items.length)),
			layout: USAGE_ACTION_LAYOUT,
		});
		this.addChild(this.selectList);
		this.addChild(new SelectorNavigationFooter(interfaceText().selectors.shared.select));
	}

	handleInput(data: string): void {
		this.selectList.handleInput(data);
	}

	getSelectList(): SelectList {
		return this.selectList;
	}
}
