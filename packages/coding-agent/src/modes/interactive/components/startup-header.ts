/** Welcome hints use the same bindings and action names as the full shortcut window. */
import type { Keybinding } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { keyText, primaryKeyText, rawKeyHint, shortcutListHint } from "../../../presentation/keybinding-hints.ts";
import { theme } from "../../../presentation/theme-model.ts";

function hint(action: Keybinding, compactLabel?: string): string {
	const keys = compactLabel ? primaryKeyText(action) : keyText(action);
	return keys ? rawKeyHint(keys, compactLabel ?? interfaceText().keys.bindings[action]) : "";
}

export function expandedStartupHints(): string {
	const { interactive, keys } = interfaceText();
	const words = interactive.startup;
	const { rows } = keys.window;
	return [
		hint("app.interrupt"),
		hint("app.clear"),
		hint("app.exit"),
		hint("app.suspend"),
		hint("tui.editor.deleteToLineEnd"),
		hint("app.thinking.cycle"),
		hint("app.model.cycleForward"),
		hint("app.model.cycleBackward"),
		hint("app.model.select"),
		hint("app.tools.expand"),
		hint("app.agents.open"),
		hint("app.transcript.open"),
		hint("app.conversation.latest"),
		hint("app.thinking.toggle"),
		hint("app.editor.external"),
		rawKeyHint("/", rows.slashCommands),
		rawKeyHint("!", rows.runBash),
		rawKeyHint("!!", rows.runBashExcluded),
		hint("app.message.followUp"),
		rawKeyHint(">>", rows.followUpPrefix),
		hint("app.message.dequeue"),
		hint("tui.editor.cursorUp"),
		hint("app.clipboard.pasteImage"),
		rawKeyHint(words.dropFiles, words.toAttach),
	]
		.filter(Boolean)
		.join("\n");
}

/** Leave typing gestures to the prompt. Keep interruption and reading controls near the first exchange. */
export function compactStartupHints(): string {
	const words = interfaceText().interactive.startup.compact;
	const followUp = primaryKeyText("app.message.followUp");
	return [
		hint("app.interrupt", words.interrupt),
		// Windows Terminal normally consumes Alt+Enter before it reaches Pi.
		rawKeyHint(!followUp || (process.env.WT_SESSION && followUp === "alt+enter") ? ">>" : followUp, words.followUp),
		hint("app.transcript.open", words.transcript),
		hint("app.conversation.latest", words.latest),
	]
		.filter(Boolean)
		.join(theme.fg("muted", " · "));
}

export function startupHelpLine(): string {
	const expand = primaryKeyText("app.tools.expand");
	return theme.fg("dim", expand ? interfaceText().interactive.startup.fullHelp(expand) : shortcutListHint());
}

export function startupOnboarding(): string {
	return theme.fg("dim", interfaceText().interactive.startup.onboarding);
}
