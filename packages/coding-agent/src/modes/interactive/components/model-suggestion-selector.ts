import type { SelectItem, SelectListLayoutOptions } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import type { ModelSuggestion } from "../../../core/models/default-model-suggestions.ts";
import { BorderedSelectListComponent } from "./selector-list.ts";

const MODEL_SUGGESTION_SELECT_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 22,
	maxPrimaryColumnWidth: 40,
};

/**
 * Picker over the local-model suggestions: the user chooses a suggestion instead of retyping a
 * ref, and the caller then installs it, probes it on THIS host, and lands its candidate role
 * pre-selected. Known non-tool-callers and unverified candidates have distinct labels.
 */
export class ModelSuggestionSelectorComponent extends BorderedSelectListComponent {
	constructor(
		suggestions: readonly ModelSuggestion[],
		onSelect: (suggestion: ModelSuggestion) => void,
		onCancel: () => void,
	) {
		const text = interfaceText().selectors.modelSuggestion;
		const items: SelectItem[] = suggestions.map((suggestion, index) => ({
			value: String(index),
			label: `${suggestion.name}${
				suggestion.toolCalling === false
					? text.noToolCalling
					: suggestion.toolCalling === "unverified"
						? text.unverifiedToolCalling
						: ""
			}`,
			// Surface the note (quant/RAM caveats) here so a caveat is seen BEFORE the pull, not as a
			// confusing failure after picking.
			description: text.description(suggestion.role, suggestion.rationale, suggestion.note),
		}));

		super({
			items,
			maxVisible: 8,
			layout: MODEL_SUGGESTION_SELECT_LIST_LAYOUT,
			heading: [text.prompt],
			onSelect: (value) => {
				const suggestion = suggestions[Number(value)];
				if (suggestion) onSelect(suggestion);
			},
			onCancel,
		});
	}
}
