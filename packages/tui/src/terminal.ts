import * as path from "node:path";
import { wrapBracketedPaste } from "./bracketed-paste.ts";
import { createTerminalCapture } from "./debug-capture.ts";
import { setKittyProtocolActive } from "./keys.ts";
import { loadNativeAddon } from "./native-loader.ts";
import { isNativeModifierPressed } from "./native-modifiers.ts";
import { StdinBuffer } from "./stdin-buffer.ts";
import { restoreTerminalRawMode } from "./terminal-raw-mode.ts";
import { TerminalViewportMode } from "./viewport-mode.ts";

const TERMINAL_PROGRESS_KEEPALIVE_MS = 1000;
const TERMINAL_PROGRESS_ACTIVE_SEQUENCE = "\x1b]9;4;3\x07";
const TERMINAL_PROGRESS_CLEAR_SEQUENCE = "\x1b]9;4;0;\x07";
const APPLE_TERMINAL_SHIFT_ENTER_SEQUENCE = "\x1b[13;2u";
const DESIRED_KITTY_KEYBOARD_PROTOCOL_FLAGS = 7;
const KITTY_KEYBOARD_PROTOCOL_FALLBACK_TIMEOUT_MS = 150;
const KEYBOARD_PROTOCOL_RESPONSE_FRAGMENT_TIMEOUT_MS = 150;
const KITTY_KEYBOARD_PROTOCOL_QUERY = `\x1b[>${DESIRED_KITTY_KEYBOARD_PROTOCOL_FLAGS}u\x1b[?u\x1b[c`;

export function verticalCursorMove(lines: number): string {
	if (lines > 0) return `\x1b[${lines}B`;
	if (lines < 0) return `\x1b[${-lines}A`;
	return "";
}

export type KeyboardProtocolNegotiationSequence =
	| { type: "kitty-flags"; flags: number }
	| { type: "device-attributes" };

type WindowsConsoleModeHelper = {
	enableVirtualTerminalInput: () => boolean;
};

function isWindowsConsoleModeHelper(value: unknown): value is WindowsConsoleModeHelper {
	if (typeof value !== "object" || value === null) return false;
	return (
		"enableVirtualTerminalInput" in value &&
		typeof (value as { enableVirtualTerminalInput?: unknown }).enableVirtualTerminalInput === "function"
	);
}

export function parseKeyboardProtocolNegotiationSequence(
	sequence: string,
): KeyboardProtocolNegotiationSequence | undefined {
	const kittyFlags = sequence.match(/^\x1b\[\?(\d+)u$/);
	if (kittyFlags) {
		return { type: "kitty-flags", flags: Number.parseInt(kittyFlags[1]!, 10) };
	}
	if (/^\x1b\[\?[\d;]*c$/.test(sequence)) {
		return { type: "device-attributes" };
	}
	return undefined;
}

function isKeyboardProtocolNegotiationSequencePrefix(sequence: string, allowBareEscapePrefix: boolean): boolean {
	return (allowBareEscapePrefix && sequence === "\x1b") || sequence === "\x1b[" || /^\x1b\[\?[\d;]*$/.test(sequence);
}

export function isAppleTerminalSession(): boolean {
	return process.platform === "darwin" && process.env.TERM_PROGRAM === "Apple_Terminal";
}

export function normalizeAppleTerminalInput(data: string, isAppleTerminal: boolean, isShiftPressed: boolean): string {
	if (isAppleTerminal && data === "\r" && isShiftPressed) return APPLE_TERMINAL_SHIFT_ENTER_SEQUENCE;
	return data;
}

/**
 * Minimal terminal interface for TUI
 */
export interface Terminal {
	// Start the terminal with input and resize handlers
	start(onInput: (data: string) => void, onResize: () => void): void;

	// Stop the terminal and restore state
	stop(): void;

	/**
	 * Drain stdin before exiting to prevent Kitty key release events from
	 * leaking to the parent shell over slow SSH connections.
	 * @param maxMs - Maximum time to drain (default: 1000ms)
	 * @param idleMs - Exit early if no input arrives within this time (default: 50ms)
	 */
	drainInput(maxMs?: number, idleMs?: number): Promise<void>;

	// Write output to terminal
	write(data: string): void;

	// Get terminal dimensions
	get columns(): number;
	get rows(): number;
	/** Owns the entire visible screen. Inline terminals share their screen with the parent shell. */
	readonly alternateScreen?: boolean;

	// Whether Kitty keyboard protocol is active
	get kittyProtocolActive(): boolean;

	/**
	 * Hand the mouse to the application (button-event tracking) or back to the emulator. Optional:
	 * only a terminal that owns a full-screen viewport has a mouse to give.
	 */
	setMouseTracking?(enabled: boolean): void;
	setMouseSuspended?(suspended: boolean): void;

	// Cursor positioning (relative to current position)
	moveBy(lines: number): void; // Move cursor up (negative) or down (positive) by N lines

	// Cursor visibility
	hideCursor(): void; // Hide the cursor
	showCursor(): void; // Show the cursor

	// Clear operations
	clearLine(): void; // Clear current line
	clearFromCursor(): void; // Clear from cursor to end of screen
	clearScreen(): void; // Clear entire screen and move cursor to (0,0)

	// Title operations
	setTitle(title: string): void; // Set terminal window title

	// Progress indicator (OSC 9;4)
	setProgress(active: boolean): void;

	readonly inputOnly?: boolean;
}

/** Own the exact stream and prior raw mode across the output terminal's setup and shutdown steps. */
class TerminalInput {
	private stream?: NodeJS.ReadStream;
	private wasRaw = false;
	private detach?: () => void;

	resume(stream: NodeJS.ReadStream, raw: boolean): void {
		this.stream = stream;
		this.wasRaw = stream.isRaw || false;
		if (raw && stream.setRawMode) stream.setRawMode(true);
		stream.setEncoding("utf8");
		stream.resume();
	}

	listen(onSequence: (sequence: string) => void, onPaste = onSequence): void {
		const stream = this.stream!;
		const buffer = new StdinBuffer({ detectUnframedPaste: process.platform === "win32" });
		buffer.on("data", (sequence) => onSequence(sequence));
		buffer.on("paste", (content) => onPaste(wrapBracketedPaste(content)));
		const read = (data: string) => buffer.process(data);
		this.detach = () => {
			buffer.destroy();
			buffer.removeAllListeners();
			stream.removeListener("data", read);
		};
		stream.on("data", read);
	}

	stop(afterDetach?: () => void): void {
		this.detach?.();
		this.detach = undefined;
		afterDetach?.();
		if (!this.stream) return;
		// Pause before restoring raw mode so buffered Ctrl+D cannot reach the parent shell over SSH.
		this.stream.pause();
		restoreTerminalRawMode(this.stream, this.wasRaw);
		this.stream = undefined;
	}
}

export class InputOnlyTerminal implements Terminal {
	readonly inputOnly = true;
	readonly columns = 80;
	readonly rows = 24;
	readonly kittyProtocolActive = false;
	private readonly input: NodeJS.ReadStream;
	private readonly stdin = new TerminalInput();

	constructor(input: NodeJS.ReadStream = process.stdin) {
		this.input = input;
	}

	start(onInput: (data: string) => void, _onResize: () => void): void {
		this.stdin.resume(this.input, this.input.isTTY);
		this.stdin.listen(onInput);
	}

	stop(): void {
		this.stdin.stop();
	}

	async drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {}
	write(_data: string): void {}
	moveBy(_lines: number): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(_title: string): void {}
	setProgress(_active: boolean): void {}
}

/**
 * Real terminal using process.stdin/stdout
 */
export class ProcessTerminal implements Terminal {
	private readonly viewportMode?: TerminalViewportMode;

	constructor(options: { workbench?: boolean; mouse?: boolean } = {}) {
		if (options.workbench)
			this.viewportMode = new TerminalViewportMode((data) => this.write(data), { mouse: options.mouse });
	}

	get alternateScreen(): boolean {
		return this.viewportMode !== undefined;
	}

	setMouseSuspended(suspended: boolean): void {
		this.viewportMode?.setMouseSuspended(suspended);
	}

	setMouseTracking(enabled: boolean): void {
		this.viewportMode?.setMouseTracking(enabled);
	}

	private readonly stdin = new TerminalInput();
	private input?: { receive: (data: string) => void; drains: number };
	private resizeHandler?: () => void;
	private _kittyProtocolActive = false;
	private _modifyOtherKeysActive = false;
	private keyboardProtocolPushed = false;
	private keyboardResponse?: "pending" | "late";
	private keyboardProtocolNegotiationBuffer = "";
	private keyboardProtocolFallbackTimer?: ReturnType<typeof setTimeout>;
	private keyboardProtocolBufferFlushTimer?: ReturnType<typeof setTimeout>;
	private progressInterval?: ReturnType<typeof setInterval>;
	private readonly writeCapture = process.env.PI_TUI_WRITE_LOG
		? createTerminalCapture(process.env.PI_TUI_WRITE_LOG)
		: undefined;

	get kittyProtocolActive(): boolean {
		return this._kittyProtocolActive;
	}

	private get inputHandler() {
		return this.input?.drains === 0 ? this.input.receive : undefined;
	}

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.viewportMode?.enter();
		this.input = { receive: onInput, drains: 0 };
		this.resizeHandler = onResize;

		this.stdin.resume(process.stdin, true);

		// Enable bracketed paste mode - terminal will wrap pastes in \x1b[200~ ... \x1b[201~
		process.stdout.write("\x1b[?2004h");

		// Set up resize handler immediately
		process.stdout.on("resize", this.resizeHandler);

		// Refresh terminal dimensions - they may be stale after suspend/resume
		// (SIGWINCH is lost while process is stopped). Unix only.
		if (process.platform !== "win32") {
			process.kill(process.pid, "SIGWINCH");
		}

		// On Windows, enable ENABLE_VIRTUAL_TERMINAL_INPUT so the console sends
		// VT escape sequences (e.g. \x1b[Z for Shift+Tab) instead of raw console
		// events that lose modifier information. Must run AFTER setRawMode(true)
		// since that resets console mode flags.
		this.enableWindowsVTInput();

		// Keep framed paste out of keyboard negotiation. Draining suppresses both kinds of input.
		this.stdin.listen(
			(sequence) => this.handleInputSequence(sequence),
			(paste) => this.inputHandler?.(paste),
		);
		this.queryAndEnableKittyProtocol();
	}

	private handleInputSequence(sequence: string): void {
		const phase = this.keyboardResponse;
		if (phase) {
			const response = this.readKeyboardProtocolNegotiationSequence(sequence, phase === "pending");
			if (response === "pending") {
				if (phase === "late") this.scheduleKeyboardProtocolNegotiationBufferFlush();
				return;
			}
			if (this.handleKeyboardProtocolNegotiationSequence(response)) return;
		}
		this.forwardInputSequence(sequence);
	}

	/**
	 * Query terminal for Kitty keyboard protocol support and enable it if available.
	 *
	 * Kitty's progressive enhancement detection requires requesting the desired
	 * flags before querying them. The trailing DA query is a sentinel supported by
	 * terminals that do not know Kitty keyboard protocol. A short timeout remains
	 * as a backup for terminals, PTYs, and SSH sessions that delay, split, or drop
	 * the DA response.
	 *
	 * The requested flags are:
	 * - 1 = disambiguate escape codes
	 * - 2 = report event types (press/repeat/release)
	 * - 4 = report alternate keys (shifted key, base layout key)
	 */
	private queryAndEnableKittyProtocol(): void {
		this.keyboardProtocolPushed = true;
		this.keyboardResponse = "pending";
		this.setKeyboardProtocolNegotiationBuffer("");
		process.stdout.write(KITTY_KEYBOARD_PROTOCOL_QUERY);
		this.keyboardProtocolFallbackTimer = setTimeout(() => {
			this.keyboardProtocolFallbackTimer = undefined;
			this.keyboardResponse = "late";
			if (this.keyboardProtocolNegotiationBuffer === "\x1b") {
				this.flushKeyboardProtocolNegotiationBufferAsInput();
			} else {
				this.scheduleKeyboardProtocolNegotiationBufferFlush();
			}
			this.enableModifyOtherKeys();
		}, KITTY_KEYBOARD_PROTOCOL_FALLBACK_TIMEOUT_MS);
	}

	private handleKeyboardProtocolNegotiationSequence(
		negotiationSequence: KeyboardProtocolNegotiationSequence | undefined,
	): boolean {
		if (!negotiationSequence) return false;
		if (negotiationSequence.type === "kitty-flags") {
			if (negotiationSequence.flags === 0 || this._kittyProtocolActive) return true;
			this._kittyProtocolActive = true;
			setKittyProtocolActive(true);
		}
		this.keyboardResponse = "late";
		this.setKeyboardProtocolNegotiationBuffer("");
		this.clearKeyboardProtocolFallbackTimer();
		if (negotiationSequence.type === "device-attributes") this.enableModifyOtherKeys();
		return true;
	}

	private readKeyboardProtocolNegotiationSequence(
		sequence: string,
		allowBareEscapePrefix: boolean,
	): KeyboardProtocolNegotiationSequence | "pending" | undefined {
		// If a saved prefix is ordinary input, forward it once and retry just the current sequence.
		let prefix = this.keyboardProtocolNegotiationBuffer;
		while (true) {
			const candidate = prefix + sequence;
			const negotiationSequence = parseKeyboardProtocolNegotiationSequence(candidate);
			if (negotiationSequence) {
				if (prefix) this.setKeyboardProtocolNegotiationBuffer("");
				return negotiationSequence;
			}
			if (isKeyboardProtocolNegotiationSequencePrefix(candidate, allowBareEscapePrefix)) {
				this.setKeyboardProtocolNegotiationBuffer(candidate);
				return "pending";
			}
			if (!prefix) return undefined;
			this.flushKeyboardProtocolNegotiationBufferAsInput();
			prefix = "";
		}
	}

	private setKeyboardProtocolNegotiationBuffer(sequence: string): void {
		if (this.keyboardProtocolBufferFlushTimer) {
			clearTimeout(this.keyboardProtocolBufferFlushTimer);
			this.keyboardProtocolBufferFlushTimer = undefined;
		}
		this.keyboardProtocolNegotiationBuffer = sequence;
	}

	private flushKeyboardProtocolNegotiationBufferAsInput(): void {
		if (!this.keyboardProtocolNegotiationBuffer) return;
		const sequence = this.keyboardProtocolNegotiationBuffer;
		this.setKeyboardProtocolNegotiationBuffer("");
		this.forwardInputSequence(sequence);
	}

	private scheduleKeyboardProtocolNegotiationBufferFlush(): void {
		if (!this.keyboardProtocolNegotiationBuffer || this.keyboardProtocolBufferFlushTimer) return;
		this.keyboardProtocolBufferFlushTimer = setTimeout(() => {
			this.keyboardProtocolBufferFlushTimer = undefined;
			this.flushKeyboardProtocolNegotiationBufferAsInput();
		}, KEYBOARD_PROTOCOL_RESPONSE_FRAGMENT_TIMEOUT_MS);
	}

	private forwardInputSequence(sequence: string): void {
		if (!this.inputHandler) return;
		const isAppleTerminal = sequence === "\r" && isAppleTerminalSession();
		const input = normalizeAppleTerminalInput(
			sequence,
			isAppleTerminal,
			isAppleTerminal && isNativeModifierPressed("shift"),
		);
		this.inputHandler(input);
	}

	private enableModifyOtherKeys(): void {
		if (this._kittyProtocolActive || this._modifyOtherKeysActive) return;
		process.stdout.write("\x1b[>4;2m");
		this._modifyOtherKeysActive = true;
	}

	private clearKeyboardProtocolFallbackTimer(): void {
		if (!this.keyboardProtocolFallbackTimer) return;
		clearTimeout(this.keyboardProtocolFallbackTimer);
		this.keyboardProtocolFallbackTimer = undefined;
	}

	/**
	 * On Windows, add ENABLE_VIRTUAL_TERMINAL_INPUT (0x0200) to the stdin
	 * console handle so the terminal sends VT sequences for modified keys
	 * (e.g. \x1b[Z for Shift+Tab). Without this, libuv's ReadConsoleInputW
	 * discards modifier state and Shift+Tab arrives as plain \t.
	 */
	private enableWindowsVTInput(): void {
		if (process.platform !== "win32") return;
		try {
			const arch = process.arch;
			if (arch !== "x64" && arch !== "arm64") return;

			// Dynamic require so non-Windows and bundled/browser paths never load the
			// native helper. In the npm package native/ is next to dist/; in compiled
			// binary archives native/ is copied next to the executable.
			const nativePath = path.join("native", "win32", "prebuilds", `win32-${arch}`, "win32-console-mode.node");
			const helper = loadNativeAddon(nativePath, isWindowsConsoleModeHelper);
			if (helper) {
				helper.enableVirtualTerminalInput();
			}
		} catch {
			// Native helper not available — Shift+Tab won't be distinguishable from Tab.
		}
	}

	async drainInput(maxMs = 1000, idleMs = 50): Promise<void> {
		this.disableKeyboardProtocols();

		// A delayed drain can finish after stop and restart. It owns only the input it muted.
		const input = this.input;
		const stream = process.stdin;

		let lastDataTime = Date.now();
		const onData = () => {
			lastDataTime = Date.now();
		};

		stream.on("data", onData);
		if (input) input.drains++;
		const endTime = Date.now() + maxMs;

		try {
			while (true) {
				const now = Date.now();
				const timeLeft = endTime - now;
				if (timeLeft <= 0) break;
				if (now - lastDataTime >= idleMs) break;
				await new Promise((resolve) => setTimeout(resolve, Math.min(idleMs, timeLeft)));
			}
		} finally {
			stream.removeListener("data", onData);
			if (input) input.drains--;
		}
	}

	private disableKeyboardProtocols(): void {
		const shouldDisableKittyProtocol =
			this.keyboardProtocolPushed || this._kittyProtocolActive || this.keyboardResponse === "pending";
		if (this.keyboardResponse === "late") this.keyboardResponse = undefined;
		this.setKeyboardProtocolNegotiationBuffer("");
		this.clearKeyboardProtocolFallbackTimer();
		if (shouldDisableKittyProtocol) {
			// Disable Kitty keyboard protocol first so any late key releases
			// do not generate new Kitty escape sequences.
			process.stdout.write("\x1b[<u");
			this.keyboardProtocolPushed = false;
			this._kittyProtocolActive = false;
			setKittyProtocolActive(false);
		}
		this.keyboardResponse = undefined;
		if (this._modifyOtherKeysActive) {
			process.stdout.write("\x1b[>4;0m");
			this._modifyOtherKeysActive = false;
		}
	}

	stop(): void {
		if (this.clearProgressInterval()) {
			process.stdout.write(TERMINAL_PROGRESS_CLEAR_SEQUENCE);
		}

		// Disable bracketed paste mode
		process.stdout.write("\x1b[?2004l");

		this.disableKeyboardProtocols();
		this.viewportMode?.leave();

		this.stdin.stop(() => {
			this.input = undefined;
			if (this.resizeHandler) {
				process.stdout.removeListener("resize", this.resizeHandler);
				this.resizeHandler = undefined;
			}
		});
	}

	write(data: string): void {
		process.stdout.write(data);
		this.writeCapture?.write(data);
	}

	get columns(): number {
		return process.stdout.columns || Number(process.env.COLUMNS) || 80;
	}

	get rows(): number {
		return process.stdout.rows || Number(process.env.LINES) || 24;
	}

	moveBy(lines: number): void {
		const move = verticalCursorMove(lines);
		if (move) process.stdout.write(move);
	}

	hideCursor(): void {
		process.stdout.write("\x1b[?25l");
	}

	showCursor(): void {
		process.stdout.write("\x1b[?25h");
	}

	clearLine(): void {
		process.stdout.write("\x1b[K");
	}

	clearFromCursor(): void {
		process.stdout.write("\x1b[J");
	}

	clearScreen(): void {
		process.stdout.write("\x1b[2J\x1b[H"); // Clear screen and move to home (1,1)
	}

	setTitle(title: string): void {
		// OSC 0;title BEL - set terminal window title
		process.stdout.write(`\x1b]0;${title}\x07`);
	}

	setProgress(active: boolean): void {
		if (!process.stdout.isTTY) {
			this.clearProgressInterval();
			return;
		}
		if (active) {
			// OSC 9;4;3 - indeterminate progress
			process.stdout.write(TERMINAL_PROGRESS_ACTIVE_SEQUENCE);
			if (!this.progressInterval) {
				this.progressInterval = setInterval(() => {
					process.stdout.write(TERMINAL_PROGRESS_ACTIVE_SEQUENCE);
				}, TERMINAL_PROGRESS_KEEPALIVE_MS);
				this.progressInterval.unref?.();
			}
		} else {
			this.clearProgressInterval();
			// OSC 9;4;0 - clear progress
			process.stdout.write(TERMINAL_PROGRESS_CLEAR_SEQUENCE);
		}
	}

	private clearProgressInterval(): boolean {
		if (!this.progressInterval) return false;
		clearInterval(this.progressInterval);
		this.progressInterval = undefined;
		return true;
	}
}
