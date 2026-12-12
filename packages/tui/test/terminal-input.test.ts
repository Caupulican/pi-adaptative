import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { BracketedPasteBuffer, wrapBracketedPaste } from "../src/bracketed-paste.ts";
import { InputOnlyTerminal, ProcessTerminal } from "../src/terminal.ts";

function stream(isTTY: boolean, isRaw: boolean) {
	return Object.assign(new EventEmitter(), {
		isTTY,
		isRaw,
		setRawMode: vi.fn(),
		setEncoding: vi.fn(),
		resume: vi.fn(),
		pause: vi.fn(),
	});
}

it.each([true, false])("restores only the raw mode acquired by input-only TTY %s", (tty) => {
	const input = stream(tty, true);
	const terminal = new InputOnlyTerminal(input as unknown as NodeJS.ReadStream);
	const receive = vi.fn();
	terminal.start(receive, vi.fn());
	input.emit("data", wrapBracketedPaste("a\nb"));
	terminal.stop();
	terminal.stop();
	expect(receive).toHaveBeenCalledExactlyOnceWith(wrapBracketedPaste("a\nb"));
	expect(input.listenerCount("data")).toBe(0);
	expect(input.pause).toHaveBeenCalledOnce();
	expect(input.setRawMode.mock.calls).toEqual(tty ? [[true], [true]] : []);
});

it("negotiates Kitty outside paste and keeps an old drain from restoring a superseded handler", async () => {
	const stdin = stream(true, false);
	const stdout = Object.assign(new EventEmitter(), { write: vi.fn() });
	vi.useFakeTimers();
	vi.stubGlobal(
		"process",
		Object.create(process, {
			stdin: { value: stdin },
			stdout: { value: stdout },
			kill: { value: vi.fn() },
			platform: { value: "linux" },
			env: { value: {} },
		}),
	);
	try {
		const terminal = new ProcessTerminal();
		const receive = vi.fn();
		terminal.start(receive, vi.fn());
		try {
			stdin.emit("data", wrapBracketedPaste("\x1b[?7u"));
			expect(terminal.kittyProtocolActive).toBe(false);
			stdin.emit("data", "\x1b[?7");
			stdin.emit("data", "u\x1b[?1;2c");
			expect(terminal.kittyProtocolActive).toBe(true);
			expect(receive).toHaveBeenCalledExactlyOnceWith(wrapBracketedPaste("\x1b[?7u"));
		} finally {
			terminal.stop();
		}
		expect(stdout.write.mock.calls.flat()).toEqual([
			"\x1b[?2004h",
			"\x1b[>7u\x1b[?u\x1b[c",
			"\x1b[?2004l",
			"\x1b[<u",
		]);
		expect(stdout.listenerCount("resize")).toBe(0);
		expect(stdin.listenerCount("data")).toBe(0);
		expect(stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
		expect(stdin.pause.mock.invocationCallOrder[0]).toBeLessThan(stdin.setRawMode.mock.invocationCallOrder[1]!);

		const next = vi.fn();
		terminal.start(receive, vi.fn());
		const draining = terminal.drainInput(5, 5);
		stdin.emit("data", "a");
		terminal.stop();
		terminal.start(next, vi.fn());
		try {
			vi.advanceTimersByTime(5);
			await draining;
			stdin.emit("data", "b");
			expect(next).toHaveBeenCalledExactlyOnceWith("b");
			expect(receive).toHaveBeenCalledOnce();
		} finally {
			terminal.stop();
		}
	} finally {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	}
});

it("preserves a partial closing delimiter across an idle paste drain", () => {
	const paste = new BracketedPasteBuffer();
	paste.start("a\x1b[20");
	expect(paste.drainPending()).toBe("a");
	expect(paste.appendChunk("1~b")).toEqual({ kind: "complete", content: "", remainder: "b" });
	expect(paste.isActive).toBe(false);
});
