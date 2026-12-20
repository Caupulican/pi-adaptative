/**
 * Interactive slash-command adapters for `/orchestrator` (Swarm profile management) and
 * `/cowork` (managed `lazygit` live review window), keeping `interactive-mode.ts` minimal.
 */

import type { TUI } from "@caupulican/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { CoworkAutoMode, CoworkCommandPort, CoworkSettings } from "../../kernel/cowork-contracts.ts";
import { isRecordObject } from "../../kernel/utils/value-guards.ts";
import { handleCoworkCommand } from "./cowork-commands.ts";
import { handleOrchestratorCommand, type OrchestratorCommandSettings } from "./orchestrator-commands.ts";

export interface CommandExtrasHost {
	readonly session: AgentSession;
	readonly settingsManager: OrchestratorCommandSettings & {
		getCoworkSettings?(): CoworkSettings | undefined;
		setCoworkSettings?(settings: CoworkSettings, scope?: "global" | "project"): void;
	};
	readonly ui: TUI;
	readonly sessionManager: { getCwd(): string };
}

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
	handleOrchestratorCommand(
		{
			session: host.session,
			ui: host.ui,
			settingsManager: host.settingsManager,
			showStatus,
			showError: showStatus,
		},
		text,
	);
}

function supportsCoworkWindows(value: unknown): value is CoworkCommandPort["windowManager"] {
	return (
		isRecordObject(value) &&
		typeof value.open === "function" &&
		typeof value.closeAll === "function" &&
		typeof value.status === "function"
	);
}

export async function runCoworkSlashCommand(
	host: CommandExtrasHost,
	args: string,
	showStatus: (message: string) => void,
): Promise<void> {
	const binding = host.session.cowork;
	if (!binding) return showStatus("Live cowork is not enabled in this session.");
	const controls = binding.commandPort;
	let windowManager = controls?.windowManager;
	if (!controls) {
		// SDK factories predating the lazy command port own their startup and return an opaque manager.
		await binding.ensureStarted();
		const manager = binding.getWindowManager();
		if (supportsCoworkWindows(manager)) windowManager = manager;
	}
	const getSettings = () => (controls ? controls.getSettings() : host.settingsManager.getCoworkSettings?.());
	const setAutoMode = host.settingsManager.setCoworkSettings
		? (mode: CoworkAutoMode) =>
				host.settingsManager.setCoworkSettings?.({ ...getSettings(), autoMode: mode }, "global")
		: undefined;
	await handleCoworkCommand(
		{
			cwd: host.sessionManager.getCwd(),
			session: host.session,
			ui: host.ui,
			cowork: {
				windowManager,
				reviewState: binding.reviewState,
				getSettings,
				setAutoMode,
				handleVerdict: controls ? (event) => controls.handleVerdict(event) : undefined,
			},
			showStatus,
		},
		args,
	);
}
