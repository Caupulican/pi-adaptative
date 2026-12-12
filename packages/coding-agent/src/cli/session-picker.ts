/** Standalone session selection for --resume. */
import { getAgentDir, getSessionsDir } from "../config.ts";
import { exitProcess } from "../core/process-end-recorder.ts";
import { listAllSessions, listSessions } from "../core/session-manager-factory.ts";
import { SessionSelectorComponent } from "../modes/interactive/components/session-selector.ts";
import { runStandaloneScreen, type StandaloneScreenSettings } from "./standalone-screen.ts";

export async function selectSession(
	settings: StandaloneScreenSettings,
	cwd: string,
	sessionDir?: string,
): Promise<string | null> {
	const agentDir = getAgentDir();
	const path = await runStandaloneScreen<string | null | undefined>(
		settings,
		(ui, finish, keybindings) => {
			const component = new SessionSelectorComponent(
				(onProgress) => listSessions(cwd, sessionDir, onProgress),
				(onProgress) => listAllSessions(sessionDir, onProgress),
				finish,
				() => finish(null),
				() => finish(undefined),
				() => ui.requestRender(),
				{
					agentDir,
					cwd,
					sessionDir,
					allSessionDir: sessionDir ?? getSessionsDir(),
					allScopeMode: sessionDir ? "flat" : "recursive",
					showRenameHint: false,
					keybindings,
				},
			);
			return { component, focus: component.getSessionList() };
		},
		true,
		agentDir,
	);
	if (path === undefined) exitProcess(0, "completed");
	return path;
}
