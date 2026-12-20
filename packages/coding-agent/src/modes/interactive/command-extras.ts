/**
 * Interactive slash-command adapters for `/orchestrator` (Swarm profile management) and
 * `/cowork` (managed `lazygit` live review window), keeping `interactive-mode.ts` minimal.
 */

import type { TUI } from "@caupulican/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { ManagedWindowManager } from "../../core/cowork/managed-window-manager.ts";
import type {
	CoworkAutoMode,
	CoworkSettings,
	CoworkVerdictEvent,
	CoworkVerdictOutcome,
} from "../../kernel/cowork-contracts.ts";
import { handleCoworkCommand } from "./cowork-commands.ts";
import { handleOrchestratorCommand } from "./orchestrator-commands.ts";

export interface CommandExtrasHost {
	readonly session: AgentSession;
	readonly settingsManager: {
		getGlobalSettings?(): unknown;
		isProjectTrusted?(): boolean;
		getOrchestratorProfile?(): string | undefined;
		setOrchestratorProfile?(profileId: string | undefined, scope?: "global" | "project"): void;
		getCoworkSettings?(): CoworkSettings | undefined;
		setCoworkSettings?(settings: CoworkSettings, scope?: "global" | "project"): void;
	};
	readonly ui: TUI;
	readonly sessionManager: { getCwd(): string; getStorageRoots(): { agentDir: string } };
}

const sessionOrchestratorIds = new WeakMap<AgentSession, string | undefined>();

export function commandExtraHandlers(
	host: CommandExtrasHost,
	showStatus: (message: string) => void,
): { handleOrchestratorCommand(args: string): void; handleCoworkCommand(args: string): Promise<void> } {
	return {
		handleOrchestratorCommand: (args) => runOrchestratorSlashCommand(host, args, showStatus),
		handleCoworkCommand: (args) => runCoworkSlashCommand(host, args, showStatus),
	};
}

export function runOrchestratorSlashCommand(
	host: CommandExtrasHost,
	args: string,
	showStatus: (message: string) => void,
): void {
	const raw = args.trim();
	const text = raw ? `/orchestrator ${raw}` : "/orchestrator";
	const cwd = host.sessionManager.getCwd();
	const agentDir = host.sessionManager.getStorageRoots().agentDir;
	handleOrchestratorCommand(
		{
			agentDir,
			cwd,
			session: host.session,
			ui: host.ui,
			settingsManager: host.settingsManager,
			isProjectTrusted: () => host.settingsManager.isProjectTrusted?.() === true,
			getActiveProfileId: () =>
				typeof host.settingsManager.getOrchestratorProfile === "function"
					? host.settingsManager.getOrchestratorProfile()
					: (sessionOrchestratorIds.get(host.session) ??
						(host.settingsManager.getGlobalSettings?.() as { orchestratorProfile?: string } | undefined)
							?.orchestratorProfile),
			setActiveProfile: (compiled) => {
				if (typeof host.settingsManager.setOrchestratorProfile !== "function") {
					sessionOrchestratorIds.set(host.session, compiled?.profileId);
				}
			},
			showStatus,
			showError: showStatus,
		},
		text,
	);
}

export async function runCoworkSlashCommand(
	host: CommandExtrasHost,
	args: string,
	showStatus: (message: string) => void,
): Promise<void> {
	const binding = host.session.cowork;
	if (!binding) return showStatus("Live cowork is not enabled in this session.");
	await binding.ensureStarted();
	const wm = binding.getWindowManager() as ManagedWindowManager | undefined;
	if (!wm) return showStatus("Live cowork window manager is unavailable.");
	const getSettings = (): CoworkSettings => ({
		autoMode: "auto",
		layout: "split",
		splitRatio: 0.45,
		keepOpenOnExit: false,
		...(host.settingsManager.getCoworkSettings?.() ??
			(host.settingsManager.getGlobalSettings?.() as { cowork?: CoworkSettings } | undefined)?.cowork),
	});
	const setAutoMode = host.settingsManager.setCoworkSettings
		? (mode: CoworkAutoMode) =>
				host.settingsManager.setCoworkSettings?.({ ...getSettings(), autoMode: mode }, "global")
		: undefined;
	const verdictTarget = binding as { handleVerdict?: (event: CoworkVerdictEvent) => CoworkVerdictOutcome };
	const handleVerdict =
		typeof verdictTarget.handleVerdict === "function"
			? (e: CoworkVerdictEvent) => verdictTarget.handleVerdict!(e)
			: undefined;
	await handleCoworkCommand(
		{
			cwd: host.sessionManager.getCwd(),
			session: host.session,
			ui: host.ui,
			cowork: { windowManager: wm, reviewState: binding.reviewState, getSettings, setAutoMode, handleVerdict },
			showStatus,
		},
		args,
	);
}
