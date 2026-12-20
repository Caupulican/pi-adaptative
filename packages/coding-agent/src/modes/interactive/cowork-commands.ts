/**
 * `/cowork [open|close|auto|manual|off|status|accept|clear-blocks]` interactive command handler.
 * Renders status in the shared scrollable `InspectionOverlay` during live foreground turns
 * (with status-line fallback) and declares `concurrency: "always"` so live review controls stay
 * responsive during running turns.
 */

import type {
	CoworkAutoMode,
	CoworkCommandPort,
	CoworkReviewStatePort,
	CoworkVerdictEvent,
} from "../../kernel/cowork-contracts.ts";
import type { ForegroundTurnSessionLike } from "../../kernel/slash-commands.ts";
import { presentInspectionReport } from "./components/inspection-overlay.ts";

export const COWORK_COMMAND_META = {
	name: "cowork",
	concurrency: "always" as const,
	description: "Control live cowork diff window and review gates",
	usage: "/cowork [open|close|auto|manual|off|status|accept|clear-blocks]",
};

export interface CoworkCommandHost {
	readonly cwd: string;
	readonly session?: ForegroundTurnSessionLike;
	readonly ui?: unknown;
	readonly cowork?: Partial<CoworkCommandPort> & {
		reviewState: CoworkReviewStatePort;
		setAutoMode?: (mode: CoworkAutoMode) => void;
	};
	showStatus(message: string): void;
}

export function formatCoworkStatusLines(host: CoworkCommandHost): string[] {
	const cowork = host.cowork;
	if (!cowork) {
		return ["Cowork", "Status: unavailable in this session."];
	}
	const status = cowork.windowManager?.status();
	const snapshot = cowork.reviewState.snapshot();
	const settings = cowork.getSettings?.();
	const lines = [
		"Cowork",
		`Mode: ${settings?.autoMode ?? "unavailable"}`,
		`Hold: ${snapshot.coworkHold ? `paused (${snapshot.holdReason ?? "owner hold"})` : "running"}`,
		`Accepted files: ${snapshot.acceptedCount}`,
		`Active blocks: ${snapshot.blockedFiles.length}`,
		`Managed windows: ${status?.activeCount ?? "unavailable"}`,
	];
	for (const w of status?.windows ?? []) {
		const target = w.url ?? w.paneId ?? w.tmuxTarget ?? w.overlayPath ?? w.repoOrWorktreePath;
		lines.push(`  - [${w.id}] ${w.kind} (${w.backend}): ${target}`);
	}
	for (const b of snapshot.blockedFiles.slice(0, 8)) {
		lines.push(`  ! ${b.file}: ${b.reason}`);
	}
	if (snapshot.blockedFiles.length > 8) {
		lines.push(`  ! (+${snapshot.blockedFiles.length - 8} more blocked file(s))`);
	}
	return lines;
}

export async function handleCoworkCommand(host: CoworkCommandHost, argsText: string): Promise<void> {
	const trimmed = argsText.trim().replace(/^\/cowork(?:\s+|$)/i, "");
	const subcommand = trimmed.split(/\s+/)[0]?.toLowerCase() || "status";
	const cowork = host.cowork;

	if (!cowork) {
		host.showStatus("Cowork is not active in this session.");
		return;
	}

	switch (subcommand) {
		case "status":
			return presentInspectionReport(
				host.session,
				host.ui,
				"Cowork",
				formatCoworkStatusLines(host).join("\n"),
				(body) => host.showStatus(body),
			);
		case "close":
		case "open": {
			if (!cowork.windowManager) return host.showStatus("Live cowork window manager is unavailable.");
			if (subcommand === "close") {
				await cowork.windowManager.closeAll();
				return host.showStatus("Closed all Pi-owned cowork windows.");
			}
			const settings = cowork.getSettings?.();
			const handle = await cowork.windowManager.open({
				kind: "diff",
				repoOrWorktreePath: host.cwd,
				layout: settings?.layout,
				splitRatio: settings?.splitRatio,
				preferredBackend: settings?.preferredBackend,
			});
			if (handle.configurationOnly) {
				host.showStatus(`Cowork prepared the lazygit configuration at ${handle.overlayPath}. No pane opened.`);
				return;
			}
			const where = handle.paneId ?? handle.tmuxTarget ?? handle.url ?? handle.overlayPath ?? handle.id;
			host.showStatus(`Cowork window open (${handle.backend}): ${where}`);
			return;
		}
		case "auto":
		case "manual":
		case "off": {
			const mode = subcommand as CoworkAutoMode;
			if (!cowork.setAutoMode) {
				host.showStatus(`Cowork mode update is unavailable in this session (requested: ${mode}).`);
				return;
			}
			cowork.setAutoMode(mode);
			host.showStatus(`Cowork mode set to ${mode}.`);
			return;
		}
		case "accept": {
			const event: CoworkVerdictEvent = { verdict: "accept_all", repoRoot: host.cwd, at: Date.now() };
			const outcome = cowork.handleVerdict ? cowork.handleVerdict(event) : cowork.reviewState.applyVerdict(event);
			host.showStatus(
				outcome.acceptedFiles.length > 0
					? `Accepted ${outcome.acceptedFiles.length} blocked file(s) in cowork review.`
					: "No blocked files to accept; cowork review state updated.",
			);
			return;
		}
		case "clear-blocks": {
			const cleared = cowork.reviewState.clearAllBlocks();
			if (cowork.handleVerdict) {
				if (cowork.reviewState.isHeld()) {
					cowork.handleVerdict({ verdict: "resume", repoRoot: host.cwd, at: Date.now() });
				}
				if (cleared > 0) {
					cowork.handleVerdict({
						verdict: "comment",
						repoRoot: host.cwd,
						note: `Cleared ${cleared} cowork block(s); completion gate unblocked.`,
						at: Date.now(),
					});
				}
			}
			host.showStatus(`Cleared ${cleared} cowork block(s).`);
			return;
		}
		default:
			host.showStatus(`Usage: ${COWORK_COMMAND_META.usage}`);
	}
}
