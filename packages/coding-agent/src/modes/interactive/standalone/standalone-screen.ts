/** A standalone selector owns the terminal until it settles, before a session UI exists. */
import { type Component, ProcessTerminal, setKeybindings, type TUI } from "@caupulican/pi-tui";
import { applyInterfaceLanguage } from "../../../core/language/language-binding.ts";
import type { SettingsManager } from "../../../core/settings/settings-manager.ts";
import { KeybindingsManager } from "../../../core/util/keybindings.ts";
import { initTheme, stopThemeWatcher } from "../../../presentation/theme/theme.ts";
import { createConfiguredTui, type TerminalSettings } from "../terminal-capability-settings.ts";

export type StandaloneScreenSettings = TerminalSettings & Pick<SettingsManager, "getTheme" | "getPlain">;

export async function runStandaloneScreen<T>(
	settings: StandaloneScreenSettings,
	create: (
		ui: TUI,
		finish: (value: T) => void,
		keys: KeybindingsManager,
	) => { component: Component; focus: Component },
	watchTheme = false,
	agentDir?: string,
): Promise<T> {
	try {
		initTheme(settings.getTheme(), watchTheme);
		await applyInterfaceLanguage(settings, process.env);
		const keys = KeybindingsManager.create(agentDir);
		setKeybindings(keys);
		const ui = createConfiguredTui(settings, () => new ProcessTerminal());
		let stopped = false;
		const stop = () => {
			if (stopped) return;
			stopped = true;
			ui.stop();
		};
		try {
			return await new Promise<T>((resolve, reject) => {
				const { component, focus } = create(
					ui,
					(value) => {
						// Detach input before the next key in this same stdin batch.
						try {
							stop();
							resolve(value);
						} catch (error) {
							reject(error);
						}
					},
					keys,
				);
				if (stopped) return;
				ui.addChild(component);
				ui.setFocus(focus);
				ui.start();
			});
		} finally {
			stop();
		}
	} finally {
		if (watchTheme) stopThemeWatcher();
	}
}
