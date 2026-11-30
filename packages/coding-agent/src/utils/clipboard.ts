import { platform } from "os";
import { spawnProcess, waitForChildProcessWithTermination } from "./child-process.ts";
import { isWaylandSession } from "./clipboard-image.ts";
import { clipboard } from "./clipboard-native.ts";
import { isWslEnvironment } from "./platform.ts";

async function runClipboardCommand(
	command: string,
	args: string[],
	input: string,
	timeoutMs: number,
	detached: boolean,
	signal: AbortSignal,
): Promise<void> {
	const proc = spawnProcess(command, args, { detached, stdio: ["pipe", "ignore", "ignore"] });
	const completion = waitForChildProcessWithTermination(proc, { timeoutMs, killGraceMs: 1_000, signal });
	proc.stdin?.on("error", () => {
		// A helper may close stdin early. Its exit status determines copy success.
	});
	proc.stdin?.end(input);
	const terminal = await completion;
	if (terminal.reason !== "exited" || terminal.code !== 0) {
		throw new Error(`${command} failed (${terminal.reason}, code ${terminal.code ?? "unknown"})`);
	}
}

const MAX_OSC52_ENCODED_LENGTH = 100_000;
const MAX_CLIPBOARD_TEXT_BYTES = 10 * 1024 * 1024;
const POWERSHELL_READ_ARGS = ["-NoProfile", "-NonInteractive", "-Command", "Get-Clipboard -Raw"];

function isRemoteSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY || env.MOSH_CONNECTION);
}

function emitOsc52(text: string): boolean {
	const encoded = Buffer.from(text).toString("base64");
	if (encoded.length > MAX_OSC52_ENCODED_LENGTH) {
		return false;
	}
	process.stdout.write(`\x1b]52;c;${encoded}\x07`);
	return true;
}

const COPY_TIMEOUT_MS = 5000;
let copyGeneration = 0;
let activeCopyAbort: AbortController | undefined;
let pendingLocalWrite: Promise<void> | undefined;

async function copyToX11Clipboard(text: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
	try {
		await runClipboardCommand("xclip", ["-selection", "clipboard"], text, timeoutMs, false, signal);
	} catch (error) {
		if (signal.aborted) throw error;
		await runClipboardCommand("xsel", ["--clipboard", "--input"], text, timeoutMs, false, signal);
	}
}

async function writeLocalClipboard(text: string, signal: AbortSignal): Promise<void> {
	const p = platform();
	// The Linux addon cannot retain X11 selection ownership after setText resolves.
	if (clipboard && p !== "linux") {
		try {
			await clipboard.setText(text);
			return;
		} catch {
			if (signal.aborted) return;
		}
	}
	const run = (command: string, args: string[] = [], detached = false) =>
		runClipboardCommand(command, args, text, COPY_TIMEOUT_MS, detached, signal);
	if (p === "darwin") return run("pbcopy");
	if (p === "win32") return run("clip");

	if (process.env.TERMUX_VERSION) {
		try {
			await run("termux-clipboard-set");
			return;
		} catch {
			if (signal.aborted) return;
		}
	}
	if (isWslEnvironment()) {
		try {
			await run("powershell.exe", [
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				"[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $text = [Console]::In.ReadToEnd(); if ($text.Length -gt 0) { Set-Clipboard -Value $text } else { Set-Clipboard -Value $null }",
			]);
			return;
		} catch {
			if (signal.aborted) return;
		}
		if (/^[\x00-\x7f]*$/.test(text)) {
			try {
				await run("clip.exe");
				return;
			} catch {
				if (signal.aborted) return;
			}
		}
	}
	if (process.env.WAYLAND_DISPLAY && isWaylandSession()) {
		try {
			await run("wl-copy", [], process.platform !== "win32");
			return;
		} catch {
			if (signal.aborted) return;
		}
	}
	if (process.env.DISPLAY) return copyToX11Clipboard(text, COPY_TIMEOUT_MS, signal);
	throw new Error("No local clipboard helper available");
}

export async function copyToClipboard(text: string): Promise<void> {
	const remote = isRemoteSession();
	const generation = ++copyGeneration;
	activeCopyAbort?.abort();
	const controller = new AbortController();
	activeCopyAbort = controller;
	const isStale = () => generation !== copyGeneration;
	try {
		if (!remote) {
			// An aborted helper may still be exiting, and native writes cannot be cancelled.
			if (pendingLocalWrite) {
				try {
					await pendingLocalWrite;
				} catch {
					// The previous caller handles its own failure.
				}
				if (isStale()) return;
			}
			const write = writeLocalClipboard(text, controller.signal);
			pendingLocalWrite = write;
			try {
				await write;
				return;
			} catch {
				if (isStale()) return;
			} finally {
				if (pendingLocalWrite === write) pendingLocalWrite = undefined;
			}
		}
		if (!emitOsc52(text)) throw new Error("Failed to copy to clipboard");
	} finally {
		if (!isStale()) activeCopyAbort = undefined;
	}
}

async function readClipboardCommand(command: string, args: string[], timeoutMs = 3000): Promise<string | null> {
	try {
		const controller = new AbortController();
		const proc = spawnProcess(command, args, { detached: false, stdio: ["ignore", "pipe", "ignore"] });
		const stdout = proc.stdout;
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		const completion = waitForChildProcessWithTermination(proc, {
			timeoutMs,
			killGraceMs: 500,
			signal: controller.signal,
		});
		if (!stdout) controller.abort();
		stdout?.on("error", () => controller.abort());
		stdout?.on("data", (chunk: Buffer) => {
			totalBytes += chunk.length;
			if (totalBytes > MAX_CLIPBOARD_TEXT_BYTES) {
				stdout.destroy();
				controller.abort();
				return;
			}
			chunks.push(chunk);
		});
		const terminal = await completion;
		if (controller.signal.aborted || !stdout?.readableEnded || terminal.reason !== "exited" || terminal.code !== 0)
			return null;
		return totalBytes ? Buffer.concat(chunks, totalBytes).toString("utf8") : null;
	} catch {
		return null;
	}
}

export async function readClipboardText(): Promise<string | null> {
	const p = platform();
	if (isRemoteSession()) return null;

	if (clipboard && p !== "linux") {
		try {
			const text = await clipboard.getText();
			if (text) return text;
		} catch {}
	}

	if (p === "darwin") return readClipboardCommand("pbpaste", []);
	if (p === "win32") {
		return readClipboardCommand("powershell", POWERSHELL_READ_ARGS);
	}
	if (process.env.TERMUX_VERSION) {
		const termux = await readClipboardCommand("termux-clipboard-get", []);
		if (termux) return termux;
	}
	if (isWslEnvironment()) {
		const windows = await readClipboardCommand("powershell.exe", POWERSHELL_READ_ARGS);
		if (windows) return windows.replace(/\r\n/g, "\n");
	}
	if (isWaylandSession()) {
		const wayland = await readClipboardCommand("wl-paste", ["--no-newline", "--type", "text"]);
		if (wayland) return wayland;
	}
	return (
		(await readClipboardCommand("xclip", ["-selection", "clipboard", "-target", "UTF8_STRING", "-o"])) ??
		readClipboardCommand("xsel", ["--clipboard", "--output"])
	);
}
