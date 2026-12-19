/**
 * `/cowork [open|close|auto|manual|off|status|accept|clear-blocks]` interactive command handler.
 * Renders status in a floating read-only overlay (with status-line fallback) and declares
 * `concurrency: "always"` so live review controls stay responsive during running turns.
 */

import { type Component, Container, type OverlayHandle, type OverlayOptions, Text, type TUI } from "@caupulican/pi-tui";
import type { ManagedWindowManager } from "../../core/cowork/managed-window-manager.ts";
import type { CoworkAutoMode, CoworkReviewStatePort, CoworkSettings } from "../../kernel/cowork-contracts.ts";
import { DynamicBorder } from "./components/dynamic-border.ts";

export const COWORK_COMMAND_META = {
	name: "cowork",
	concurrency: "always" as const,
	description: "Control live cowork diff window and review gates",
	usage: "/cowork [open|close|auto|manual|off|status|accept|clear-blocks]",
};

export interface CoworkCommandHost {
	readonly cwd: string;
	readonly ui?: Pick<TUI, "requestRender"> & {
		showOverlay?: (component: Component, options?: OverlayOptions) => OverlayHandle;
	};
	readonly cowork?: {
		windowManager: Pick<ManagedWindowManager, "open" | "status" | "closeAll">;
		reviewState: CoworkReviewStatePort;
		getSettings?: () => CoworkSettings;
		setAutoMode?: (mode: CoworkAutoMode) => void;
	};
	showStatus(message: string): void;
}

class ReadOnlyCoworkOverlay extends Container {
	private readonly onClose: () => void;

	constructor(lines: readonly string[], onClose: () => void) {
		super();
		this.onClose = onClose;
		this.addChild(new DynamicBorder());
		this.addChild(new Text(lines.join("\n"), 1, 0));
		this.addChild(new Text("Press Escape, Enter, or q to close.", 1, 0));
		this.addChild(new DynamicBorder());
	}

	handleInput(data: string): void {
		if (data === "\x1b" || data === "q" || data === "Q" || data === "\r" || data === "\n") {
			this.onClose();
		}
	}
}

export function formatCoworkStatusLines(host: CoworkCommandHost): string[] {
	const cowork = host.cowork;
	if (!cowork) {
		return ["Cowork", "Status: unavailable in this session."];
	}
	const { windows, activeCount } = cowork.windowManager.status();
	const snapshot = cowork.reviewState.snapshot();
	const settings = cowork.getSettings?.();
	const lines = [
		"Cowork",
		`Mode: ${settings?.autoMode ?? "manual"}`,
		`Hold: ${snapshot.coworkHold ? `paused (${snapshot.holdReason ?? "owner hold"})` : "running"}`,
		`Accepted files: ${snapshot.acceptedCount}`,
		`Active blocks: ${snapshot.blockedFiles.length}`,
		`Managed windows: ${activeCount}`,
	];
	for (const w of windows) {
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

function showReadOnlyOverlay(host: CoworkCommandHost, lines: readonly string[]): void {
	const showOverlay = host.ui?.showOverlay;
	if (!showOverlay) {
		host.showStatus(lines.join("\n"));
		return;
	}
	let handle: OverlayHandle | undefined;
	const overlay = new ReadOnlyCoworkOverlay(lines, () => {
		handle?.hide();
		host.ui?.requestRender();
	});
	handle = showOverlay(overlay, { width: "80%", maxHeight: "80%", anchor: "center" });
	host.ui?.requestRender();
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
			showReadOnlyOverlay(host, formatCoworkStatusLines(host));
			return;
		case "open": {
			const settings = cowork.getSettings?.();
			const handle = await cowork.windowManager.open({
				kind: "diff",
				repoOrWorktreePath: host.cwd,
				layout: settings?.layout,
				splitRatio: settings?.splitRatio,
				preferredBackend: settings?.preferredBackend,
			});
			const where = handle.paneId ?? handle.tmuxTarget ?? handle.url ?? handle.overlayPath ?? handle.id;
			host.showStatus(`Cowork window open (${handle.backend}): ${where}`);
			return;
		}
		case "close":
			await cowork.windowManager.closeAll();
			host.showStatus("Closed all Pi-owned cowork windows.");
			return;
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
			const outcome = cowork.reviewState.applyVerdict({
				verdict: "accept_all",
				repoRoot: host.cwd,
				at: Date.now(),
			});
			host.showStatus(
				outcome.acceptedFiles.length > 0
					? `Accepted ${outcome.acceptedFiles.length} blocked file(s) in cowork review.`
					: "No blocked files to accept; cowork review state updated.",
			);
			return;
		}
		case "clear-blocks": {
			const cleared = cowork.reviewState.clearAllBlocks();
			host.showStatus(`Cleared ${cleared} cowork block(s).`);
			return;
		}
		default:
			host.showStatus(`Usage: ${COWORK_COMMAND_META.usage}`);
	}
}
