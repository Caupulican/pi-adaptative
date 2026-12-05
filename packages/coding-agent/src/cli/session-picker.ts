/**
 * TUI session selector for --resume flag
 */

import { ProcessTerminal, setKeybindings, TUI } from "@caupulican/pi-tui";
import { getAgentDir } from "../config.ts";
import { KeybindingsManager } from "../core/keybindings.ts";
import { exitProcess } from "../core/process-end-recorder.ts";
import type { SessionInfo, SessionListProgress } from "../kernel/node.ts";
import { SessionSelectorComponent } from "../modes/interactive/components/session-selector.ts";
import type { AllScopeMode } from "../modes/interactive/components/session-selector-cache.ts";

type SessionsLoader = (onProgress?: SessionListProgress) => Promise<SessionInfo[]>;

/** Show TUI session selector and return selected session path or null if cancelled */
export async function selectSession(
	currentSessionsLoader: SessionsLoader,
	allSessionsLoader: SessionsLoader,
	options?: {
		agentDir?: string;
		cwd?: string;
		sessionDir?: string;
		allSessionDir?: string;
		allScopeMode?: AllScopeMode;
	},
): Promise<string | null> {
	return new Promise((resolve) => {
		const ui = new TUI(new ProcessTerminal());
		const keybindings = KeybindingsManager.create();
		setKeybindings(keybindings);
		let resolved = false;

		const selector = new SessionSelectorComponent(
			currentSessionsLoader,
			allSessionsLoader,
			(path: string) => {
				if (!resolved) {
					resolved = true;
					selector.dispose();
					ui.stop();
					resolve(path);
				}
			},
			() => {
				if (!resolved) {
					resolved = true;
					selector.dispose();
					ui.stop();
					resolve(null);
				}
			},
			() => {
				selector.dispose();
				ui.stop();
				exitProcess(0, "completed");
			},
			() => ui.requestRender(),
			{
				agentDir: options?.agentDir ?? getAgentDir(),
				cwd: options?.cwd ?? process.cwd(),
				sessionDir: options?.sessionDir,
				allSessionDir: options?.allSessionDir,
				allScopeMode: options?.allScopeMode,
				showRenameHint: false,
				keybindings,
			},
		);

		ui.addChild(selector);
		ui.setFocus(selector.getSessionList());
		ui.start();
	});
}
