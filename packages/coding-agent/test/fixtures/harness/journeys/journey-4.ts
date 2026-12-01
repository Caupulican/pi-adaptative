import "../builtin-install.ts";
import { loadPhoton } from "../../../../src/utils/photon.ts";
import { runJourney4AwayChannelsPhase, runJourney4ChannelsPhase } from "./journey-4-channels.ts";
import { runJourney4GmailPhase } from "./journey-4-gmail.ts";
import { runJourney4OrchestrationGatePhase } from "./journey-4-orchestration-gate.ts";
import { runJourney4PhoneTaskControls } from "./journey-4-phone-tasks.ts";
import { runJourney4CodeModePhase } from "./journey-4-pi-tools-bridge.ts";
import { runJourney4RoutineProgressPhase } from "./journey-4-routine-progress.ts";
import { runJourney4SlackPhase } from "./journey-4-slack.ts";
import { runJourney4SystemOneToolPhase } from "./journey-4-systemone-tool.ts";
import {
	runJourney4TelegramBoundsPhase,
	runJourney4TelegramDaemonPhase,
	runJourney4TelegramOwnerPhase,
	runJourney4TelegramPhase,
	runJourney4TelegramQuotaPhase,
	runJourney4TelegramWaitingPhase,
} from "./journey-4-telegram.ts";
import { runJourney4TelegramCiWatchPhase, runJourney4TelegramWatchPhase } from "./journey-4-telegram-watch.ts";
import { runJourney4WatchPhase } from "./journey-4-watch.ts";
/**
 * The real proper-lockfile runs its exclusion and lease logic; only its filesystem is redirected to the
 * active world's virtual fs through the library's own `fs` option, so no lock directory reaches disk.
 * The library's CJS export object is the one production's default import receives, so its functions
 * are rebound in place rather than through an ESM module mock.
 */
import { LIMITS_PATH, runJourney } from "./shared.ts";

export async function runJourney4(): Promise<void> {
	// Preload Photon's WASM module before the world's virtual filesystem guard activates so System One vision
	// prepares images strictly in memory inside the guarded world.
	await loadPhoton();
	await runJourney(
		{
			name: "journey-4",
			journey: 4,
			virtualNetwork: true,
			// Orchestration enabled: the root orchestrates and its workers carry out the work (the other journeys run the root directly).
			// Retain explicit hybrid coverage alongside the Pure Code Mode journeys (journey-4-pi-tools-bridge and journey-12-restart-handoff).
			settings: { codeMode: { surface: "hybrid" }, orchestrator: { delegationGate: true } },
			warningAllowances: [
				// Each refusal of the delegation gate is disclosed once to the owner: exact prefix, the refused operation after it.
				/^This session delegates task work: .+$/,
			],
			files: { [LIMITS_PATH]: "export const MAX_RETRIES = 3;\n" },
		},
		async (world) => {
			await runJourney4OrchestrationGatePhase(world);
			await runJourney4ChannelsPhase(world);
			await runJourney4TelegramPhase(world);
			await runJourney4TelegramOwnerPhase(world);
			await runJourney4PhoneTaskControls(world);
			await runJourney4TelegramBoundsPhase(world);
			await runJourney4TelegramQuotaPhase(world);
			await runJourney4TelegramDaemonPhase(world);
			await runJourney4TelegramWatchPhase(world);
			await runJourney4TelegramCiWatchPhase(world);
			await runJourney4AwayChannelsPhase(world);
			await runJourney4SlackPhase(world);
			await runJourney4GmailPhase(world);
			await runJourney4SystemOneToolPhase(world);
			await runJourney4CodeModePhase(world);
			await runJourney4RoutineProgressPhase(world);
			await runJourney4WatchPhase(world);
			// Last: it advances the clock of the channels' alarm, which every session of the world shares.
			await runJourney4TelegramWaitingPhase(world);
		},
	);
}
