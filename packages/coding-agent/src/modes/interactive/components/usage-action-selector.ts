import type { SelectItem, SelectListLayoutOptions } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { mountSelectorHeading, SelectListSurface, SelectorNavigationFooter } from "./selector-list.ts";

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

export class UsageActionSelectorComponent extends SelectListSurface {
	constructor(options: UsageActionSelectorOptions) {
		super({
			...options,
			maxVisible: Math.min(8, Math.max(2, options.items.length)),
			layout: USAGE_ACTION_LAYOUT,
		});
		mountSelectorHeading(this, "select", options.title, options.onCancel, undefined, options.subtitle || undefined);
		this.addChild(this.selectList);
		this.addChild(new SelectorNavigationFooter(interfaceText().selectors.shared.select));
	}
}
