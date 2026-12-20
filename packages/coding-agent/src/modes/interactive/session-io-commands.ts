/** Session serialization, sharing, clipboard copy and naming through per-command host ports. */

import * as fs from "node:fs";
import * as path from "node:path";
import type { EditorComponent, TUI } from "@caupulican/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import { type AgentSessionRuntime, SessionImportFileNotFoundError } from "../../core/agent-session-runtime.ts";
import { latestAssistantText } from "../../core/context/message-text.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { getAgentDir, getShareViewerUrl } from "../../core/storage/runtime-config.ts";
import { isSavedProactiveDecline } from "../../kernel/message-phase.ts";
import type { SessionManager } from "../../kernel/node.ts";
import type { ForegroundTurnSessionLike } from "../../kernel/slash-commands.ts";
import { theme } from "../../presentation/theme-model.ts";
import { spawnProcess, waitForChildProcessWithTermination } from "../../utils/child-process.ts";
import { copyToClipboard } from "../../utils/clipboard.ts";
import { acquireWorkRun } from "../../utils/work-directory.ts";
import { BorderedLoader } from "./components/bordered-loader.ts";
import { canShowLiveInspectionOverlay } from "./components/inspection-overlay.ts";
import type { EditorOverlayHost } from "./editor-overlay-host.ts";
import type { ExtensionUiHost } from "./extension-ui-host.ts";
import { appendReport, type ReportRenderHost } from "./report-commands.ts";
import { replaceSession, type SessionReplacementHost } from "./session-replacement-errors.ts";

type PathCommand = "/export" | "/import";

export interface ExportCommandHost {
	readonly session: Pick<AgentSession, "exportToJsonl" | "exportToHtml">;
	showStatus(message: string): void;
	showError(message: string): void;
}

export interface ImportCommandHost extends SessionReplacementHost {
	readonly extensionUiHost: Pick<ExtensionUiHost, "showExtensionConfirm">;
	readonly runtimeHost: Pick<AgentSessionRuntime, "importFromJsonl">;
}

export interface ShareCommandHost {
	showError(message: string): void;
	showStatus(message: string): void;
	readonly session: Pick<AgentSession, "exportToHtml"> & Partial<ForegroundTurnSessionLike>;
	readonly ui: TUI;
	readonly overlayHost: EditorOverlayHost;
	readonly editor: EditorComponent;
}

export interface CopyCommandHost {
	readonly session: Pick<AgentSession, "messages">;
	readonly sessionManager: Pick<SessionManager, "getMessageEntryId" | "getProactiveAngleWakeEntryIds">;
	showError(message: string): void;
	showStatus(message: string): void;
	/**
	 * Text for whatever selection currently takes precedence over "last assistant message" (P1h/P1k)
	 * -- e.g. the highlighted entry while the /tree selector is open. Return undefined (not called,
	 * or no selection has copyable text) to fall back to the last assistant message.
	 */
	getSelectionText?(): string | undefined;
}

export interface NameCommandHost extends ReportRenderHost {
	readonly sessionManager: Pick<SessionManager, "getSessionName">;
	showWarning(message: string): void;
	readonly session: Pick<AgentSession, "setSessionNameAsync">;
}

function getPathCommandArgument(text: string, command: PathCommand): string | undefined {
	if (!text.startsWith(`${command} `)) return undefined;
	const args = text.slice(command.length + 1).trimStart();
	if (!args) return undefined;
	if (args[0] === '"' || args[0] === "'") {
		const end = args.indexOf(args[0], 1);
		return end < 0 ? undefined : args.slice(1, end);
	}
	const space = args.search(/\s/);
	return space < 0 ? args : args.slice(0, space);
}

export async function handleExportCommand(host: ExportCommandHost, text: string): Promise<void> {
	const words = interfaceText().sessions.io;
	const outputPath = getPathCommandArgument(text, "/export");
	try {
		const filePath = outputPath?.endsWith(".jsonl")
			? host.session.exportToJsonl(outputPath)
			: await host.session.exportToHtml(outputPath);
		host.showStatus(words.exported(filePath));
	} catch (error: unknown) {
		host.showError(words.exportFailed(error instanceof Error ? error.message : words.unknownError));
	}
}

export async function handleImportCommand(host: ImportCommandHost, text: string): Promise<void> {
	const words = interfaceText().sessions.io;
	const inputPath = getPathCommandArgument(text, "/import");
	if (!inputPath) return host.showError(words.importUsage);
	if (!(await host.extensionUiHost.showExtensionConfirm(words.importTitle, words.importQuestion(inputPath))))
		return host.showStatus(words.importCancelled);
	await replaceSession(host, {
		replace: async (cwd) => {
			try {
				const result = await host.runtimeHost.importFromJsonl(inputPath, cwd);
				if (result.cancelled) host.showStatus(words.importCancelled);
				return result;
			} catch (error) {
				if (cwd || !(error instanceof SessionImportFileNotFoundError)) throw error;
				host.showError(`${words.importFailed}: ${error.message}`);
				return { cancelled: true };
			}
		},
		committed: () => host.showStatus(words.imported(inputPath)),
		failed: words.importFailed,
		cwdCancelled: words.importCancelled,
	});
}

const GH_AUTH_TIMEOUT_MS = 15_000;
const GIST_CREATE_TIMEOUT_MS = 120_000;
const GIST_KILL_GRACE_MS = 500;
const MAX_GIST_COMMAND_OUTPUT = 16 * 1024;

export async function handleShareCommand(host: ShareCommandHost): Promise<void> {
	const words = interfaceText().sessions.io;
	let authError: Error | undefined;
	const authChild = spawnProcess("gh", ["auth", "status"], {
		detached: process.platform !== "win32",
		stdio: ["ignore", "ignore", "ignore"],
		windowsHide: true,
	});
	authChild.on("error", (error) => {
		authError = error;
	});
	const authTerminal = await waitForChildProcessWithTermination(authChild, {
		timeoutMs: GH_AUTH_TIMEOUT_MS,
		killGraceMs: GIST_KILL_GRACE_MS,
	});
	if (authError) {
		const code = (authError as NodeJS.ErrnoException).code;
		host.showError(code === "ENOENT" ? words.ghMissing : words.ghAuthCheckFailed(authError.message));
		return;
	}
	if (authTerminal.reason === "timeout") {
		host.showError(words.ghAuthCheckFailed("timed out"));
		return;
	}
	if (authTerminal.code !== 0) {
		host.showError(words.ghNotLoggedIn);
		return;
	}

	const workRun = acquireWorkRun({ agentDir: getAgentDir(), category: "sharing", tenant: "gist" });
	const tempDir = workRun.path;
	const tempFile = path.join(tempDir, "session.html");
	const cleanupWorkRun = () => {
		workRun.release();
		fs.rmSync(tempDir, { recursive: true, force: true });
	};
	try {
		await host.session.exportToHtml(tempFile);
	} catch (error: unknown) {
		cleanupWorkRun();
		host.showError(words.exportFailed(error instanceof Error ? error.message : words.unknownError));
		return;
	}

	const loader = new BorderedLoader(host.ui, theme, words.creatingGist);
	let restored = false;
	let aborted = false;
	let superseded = false;
	let overlayHandle: ReturnType<TUI["showOverlay"]> | undefined;
	const restoreEditor = () => {
		if (restored) return;
		restored = true;
		loader.dispose();
		if (overlayHandle) {
			overlayHandle.hide();
			overlayHandle = undefined;
		} else if (!superseded) {
			host.overlayHost.swap(host.editor, { render: "none" });
		}
	};
	loader.onAbort = () => {
		aborted = true;
		restoreEditor();
		if (!superseded) host.showStatus(words.shareCancelled);
	};
	const onDismiss = () => {
		if (restored) return;
		superseded = true;
		loader.cancel();
	};
	if (canShowLiveInspectionOverlay(host.session, host.ui)) {
		overlayHandle = host.ui.showOverlay(loader, {
			anchor: "center",
			width: Math.min(72, Math.max(40, host.ui.terminal.columns - 8)),
			minWidth: 40,
			onRemove: onDismiss,
		});
	} else host.overlayHost.swap(loader, { onUnmount: onDismiss });

	try {
		let stdout = "";
		let stderr = "";
		const child = spawnProcess("gh", ["gist", "create", "--public=false", tempFile], {
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		child.stdout?.on("data", (data: Buffer) => {
			stdout = (stdout + data.toString("utf8")).slice(-MAX_GIST_COMMAND_OUTPUT);
		});
		child.stderr?.on("data", (data: Buffer) => {
			stderr = (stderr + data.toString("utf8")).slice(-MAX_GIST_COMMAND_OUTPUT);
		});
		const terminal = await waitForChildProcessWithTermination(child, {
			signal: loader.signal,
			timeoutMs: GIST_CREATE_TIMEOUT_MS,
			killGraceMs: GIST_KILL_GRACE_MS,
		});

		if (terminal.reason === "aborted" || aborted) return;
		restoreEditor();
		if (terminal.reason === "timeout") return host.showError(words.gistTimedOut);
		if (terminal.code !== 0) return host.showError(words.gistFailed(stderr.trim()));
		const gistUrl = stdout.trim();
		const gistId = gistUrl.split("/").pop();
		if (!gistId) return host.showError(words.gistIdUnparsed);
		host.showStatus(words.shareUrls({ url: getShareViewerUrl(gistId), gistUrl }));
	} catch (error: unknown) {
		if (!aborted) host.showError(words.gistCreateFailed(error instanceof Error ? error.message : words.unknownError));
	} finally {
		restoreEditor();
		cleanupWorkRun();
	}
}

export async function handleCopyCommand(host: CopyCommandHost): Promise<void> {
	const words = interfaceText().sessions.io;
	const selectionText = host.getSelectionText?.();
	const text =
		selectionText ??
		latestAssistantText(host.session.messages, (message) => !isSavedProactiveDecline(host.sessionManager, message));
	if (!text) return host.showError(words.nothingToCopy);
	try {
		await copyToClipboard(text);
		host.showStatus(selectionText !== undefined ? words.copiedSelection : words.copiedLast);
	} catch (error) {
		host.showError(error instanceof Error ? error.message : String(error));
	}
}

export async function handleNameCommand(host: NameCommandHost, text: string): Promise<void> {
	const words = interfaceText().sessions.io;
	const name = text.replace(/^\/name\s*/, "").trim();
	if (!name) {
		const currentName = host.sessionManager.getSessionName();
		if (currentName) appendReport(host, theme.fg("dim", words.sessionName(currentName)));
		else {
			host.showWarning(words.nameUsage);
			host.ui.requestRender();
		}
		return;
	}
	await host.session.setSessionNameAsync(name);
	appendReport(host, theme.fg("dim", words.sessionNameSet(name)));
}
