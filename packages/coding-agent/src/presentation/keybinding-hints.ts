/**
 * Utilities for formatting keybinding hints in the UI.
 */

import { getKeybindings, type Keybinding, type KeybindingsManager } from "@caupulican/pi-tui";
import { interfaceText } from "../core/language/interface-text.ts";
import { theme } from "./theme-model.ts";

export interface KeyTextFormatOptions {
	capitalize?: boolean;
}

function formatKeyPart(part: string, options: KeyTextFormatOptions): string {
	const displayPart = process.platform === "darwin" && part.toLowerCase() === "alt" ? "option" : part;
	return options.capitalize ? displayPart.charAt(0).toUpperCase() + displayPart.slice(1) : displayPart;
}

export function formatKeyText(key: string, options: KeyTextFormatOptions = {}): string {
	return key.replace(/[^+/]+/g, (part) => formatKeyPart(part, options));
}

function bindingKeys(keybinding: Keybinding, bindings = getKeybindings()): string {
	return bindings.getKeys(keybinding).join("/");
}

export function keyText(keybinding: Keybinding): string {
	return formatKeyText(bindingKeys(keybinding));
}

/** A single actionable key for compact surfaces. The shortcut list shows every alias. */
export function primaryKeyText(
	keybinding: Keybinding,
	bindings = getKeybindings(),
	options?: KeyTextFormatOptions,
): string {
	return formatKeyText(bindings.getKeys(keybinding)[0] ?? "", options);
}

/** The command remains available when the operator unbinds the empty-editor shortcut. */
export function shortcutListHint(): string {
	return interfaceText().frame.placeholder.shortcuts(primaryKeyText("app.shortcuts.show") || "/hotkeys");
}

export function keyDisplayText(keybinding: Keybinding, bindings?: KeybindingsManager): string {
	return formatKeyText(bindingKeys(keybinding, bindings), { capitalize: true });
}

/**
 * A key and what it does. A site with wording of its own passes it; a site that shows the binding the way the owner
 * finds it in their settings leaves it out and gets the binding's own description in the active language.
 */
export function keyHint(keybinding: Keybinding, description?: string): string {
	return rawKeyHint(bindingKeys(keybinding), description ?? interfaceText().keys.bindings[keybinding]);
}

export function rawKeyHint(key: string, description: string): string {
	return theme.fg("dim", formatKeyText(key)) + theme.fg("muted", ` ${description}`);
}

/** The three actions every selector offers, in the active language, in one hint line. */
export function formatSelectorActionHints(hasDefault: boolean): string {
	const text = interfaceText().selectors.shared;
	const parts = [keyHint("tui.select.confirm", text.select)];
	if (hasDefault) {
		parts.push(keyHint("app.models.save", text.setAsDefault));
	}
	parts.push(keyHint("tui.select.cancel", text.cancel));
	return parts.join("  ");
}
