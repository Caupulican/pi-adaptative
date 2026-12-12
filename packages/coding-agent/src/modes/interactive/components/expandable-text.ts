import { Text } from "@caupulican/pi-tui";
import { isNonNullObject } from "../../../core/util/value-guards.ts";

export interface Expandable {
	setExpanded(expanded: boolean): void;
}

export function isExpandable(value: unknown): value is Expandable {
	return isNonNullObject(value) && "setExpanded" in value && typeof value.setExpanded === "function";
}

export class ExpandableText extends Text implements Expandable {
	private readonly getCollapsedText: () => string;
	private readonly getExpandedText: () => string;

	constructor(
		getCollapsedText: () => string,
		getExpandedText: () => string,
		expanded = false,
		paddingX = 0,
		paddingY = 0,
	) {
		super(expanded ? getExpandedText() : getCollapsedText(), paddingX, paddingY);
		this.getCollapsedText = getCollapsedText;
		this.getExpandedText = getExpandedText;
	}

	setExpanded(expanded: boolean): void {
		this.setText(expanded ? this.getExpandedText() : this.getCollapsedText());
	}
}
