/**
 * Generic selector component for extensions.
 * Displays a list of string options with keyboard navigation.
 */

import { Container, getKeybindings, type TUI } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import type { CountdownTimer } from "./countdown-timer.ts";
import { mountSelectorHeading, SelectorListState } from "./selector-list.ts";

export interface ExtensionSelectorOptions {
	tui?: TUI;
	timeout?: number;
	onToggleToolsExpanded?: () => void;
}

export class ExtensionSelectorComponent extends Container {
	private readonly handleChoice: (data: string) => void;
	private readonly countdown: CountdownTimer | undefined;
	private onToggleToolsExpanded: (() => void) | undefined;

	constructor(
		title: string,
		options: string[],
		onSelect: (option: string) => void,
		onCancel: () => void,
		opts?: ExtensionSelectorOptions,
	) {
		super();

		this.onToggleToolsExpanded = opts?.onToggleToolsExpanded;

		this.countdown = mountSelectorHeading(this, "select", title, () => onCancel(), opts);

		this.handleChoice = SelectorListState.mountChoices(this, {
			items: options,
			label: (value) => value,
			confirmLabel: interfaceText().selectors.shared.select,
			onSelect: (value) => {
				if (value) onSelect(value);
			},
			onCancel,
		});
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "app.tools.expand")) {
			this.onToggleToolsExpanded?.();
		} else this.handleChoice(keyData);
	}

	dispose(): void {
		this.countdown?.dispose();
	}
}
