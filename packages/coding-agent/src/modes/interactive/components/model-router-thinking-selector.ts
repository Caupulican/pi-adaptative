/**
 * The thinking-level picker that follows a router role: one entry per level the routed model supports, plus the entry
 * that leaves the tier on the session's own default. The levels are identifiers and their descriptions come from the
 * catalogue.
 */

import type { SelectItem } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import type { ThinkingLevel } from "../../../kernel/index.ts";
import { thinkingLevelOption } from "../thinking-level-descriptions.ts";
import { BorderedSelectListComponent } from "./selector-list.ts";

/** The value that means "inherit the session's level for this tier"; never a thinking level of its own. */
export const MODEL_ROUTER_THINKING_INHERIT_VALUE = "__inherit_model_router_thinking__";

export type RouterThinkingLevel = ThinkingLevel | typeof MODEL_ROUTER_THINKING_INHERIT_VALUE;

export class ModelRouterThinkingSelectorComponent extends BorderedSelectListComponent {
	constructor(
		currentLevel: RouterThinkingLevel,
		availableLevels: ThinkingLevel[],
		onSelect: (level: RouterThinkingLevel) => void,
		onCancel: () => void,
	) {
		const words = interfaceText().localModels.models;
		const thinkingOptions: SelectItem[] = [
			{
				value: MODEL_ROUTER_THINKING_INHERIT_VALUE,
				label: words.thinkingInheritLabel,
				description: words.thinkingInheritDescription,
			},
			...availableLevels.map(thinkingLevelOption),
		];

		super({
			items: thinkingOptions,
			maxVisible: thinkingOptions.length,
			currentValue: currentLevel,
			onSelect: (value) => onSelect(value as RouterThinkingLevel),
			onCancel,
		});
	}
}
