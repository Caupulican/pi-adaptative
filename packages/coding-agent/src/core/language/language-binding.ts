/**
 * Gives the interface the language of the settings. Only a process that writes for a person calls this: the interactive
 * mode binds it, the bot daemon binds it for the reports it writes for the owner, and a screen drawn before a session
 * exists applies it once. Print, JSON and RPC modes, and the workers they run, never do, so every catalogue text they produce is English, like everything a model reads.
 *
 * Binding sets the language the moment it runs, so the first frame is already drawn in it, and sets it again on every
 * settings change, so a running interface follows the setting at once. The words the terminal library draws itself come
 * from its own table, so the same moment hands it the active language's words as well.
 */

import { setLibraryText } from "@caupulican/pi-tui";
import type { SettingsManager } from "../settings/settings-manager.ts";
import { interfaceText, setInterfaceLanguage } from "./interface-text.ts";
import { resolveLanguage } from "./language.ts";

/** Sets the interface language from the settings once, for a screen that does not outlive a settings change. */
export function applyInterfaceLanguage(
	settings: Pick<SettingsManager, "getPlain">,
	env: Readonly<Record<string, string | undefined>>,
): void | Promise<void> {
	const change = setInterfaceLanguage(resolveLanguage(settings.getPlain("language"), env));
	const updateLibrary = () => setLibraryText(interfaceText().library);
	if (change) return change.then(updateLibrary);
	updateLibrary();
}

/** Sets the language and follows the setting. The caller keeps the returned function and calls it to stop following. */
export function bindInterfaceLanguage(
	settingsManager: SettingsManager,
	env: Readonly<Record<string, string | undefined>>,
): () => void {
	const apply = (): void => {
		void applyInterfaceLanguage(settingsManager, env)?.catch((error) => {
			console.error(`Interface language could not be loaded: ${String(error)}`);
		});
	};
	apply();
	return settingsManager.subscribeChanges(apply);
}
