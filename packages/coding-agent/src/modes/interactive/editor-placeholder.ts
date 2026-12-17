/**
 * Lead with the input and the route to the complete shortcut list. The editor drops whole hints from the right.
 */

import { interfaceText } from "../../core/language/interface-text.ts";
import { primaryKeyText, shortcutListHint } from "../../presentation/keybinding-hints.ts";

/** The placeholder for the input. A badge means the owner is chatting with a bot rather than the root chat. */
export function composeEditorPlaceholder(botTeamBadge: string | undefined): string {
	const text = interfaceText().frame.placeholder;
	if (botTeamBadge) return text.botTeam(botTeamBadge, primaryKeyText("app.chat.switch"));
	return [text.askAnything, shortcutListHint(), text.commands, text.files, text.bash].join(" · ");
}
