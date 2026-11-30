import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { copyToClipboard, readClipboardText } from "../src/utils/clipboard.ts";

const helpers = vi.hoisted(() => ({
	spawn: vi.fn(),
	platform: vi.fn(),
	wsl: vi.fn(),
	setText: vi.fn(),
	getText: vi.fn(),
	wait: vi.fn(),
	exec: vi.fn(),
	end: vi.fn(),
}));

vi.mock("os", () => ({ platform: helpers.platform }));
vi.mock("child_process", () => ({ execSync: helpers.exec, execFileSync: helpers.exec }));
vi.mock("../src/utils/platform.ts", () => ({ isWslEnvironment: helpers.wsl }));
vi.mock("../src/utils/clipboard-native.ts", () => ({
	clipboard: { setText: helpers.setText, getText: helpers.getText },
}));
vi.mock("../src/utils/clipboard-image.ts", () => ({ isWaylandSession: () => true }));
vi.mock("../src/utils/child-process.ts", () => ({
	spawnProcess: helpers.spawn,
	waitForChildProcessWithTermination: helpers.wait,
}));

beforeEach(() => {
	vi.resetAllMocks();
	helpers.platform.mockReturnValue("linux");
	helpers.wsl.mockReturnValue(true);
	helpers.spawn.mockReturnValue({ stdin: { on: vi.fn(), end: helpers.end } });
	helpers.wait.mockResolvedValue({ reason: "exited", code: 0 });
	for (const key of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "MOSH_CONNECTION", "TERMUX_VERSION"]) {
		vi.stubEnv(key, undefined);
	}
	vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
	vi.stubEnv("DISPLAY", ":0");
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

it("waits asynchronously for PowerShell to copy UTF-8 input", async () => {
	const completion = Promise.withResolvers<{ reason: "exited"; code: number }>();
	helpers.wait.mockReturnValueOnce(completion.promise);
	const copying = copyToClipboard("café 界");
	expect(helpers.spawn).toHaveBeenCalledExactlyOnceWith(
		"powershell.exe",
		expect.arrayContaining([expect.stringContaining("[Console]::InputEncoding")]),
		{ detached: false, stdio: ["pipe", "ignore", "ignore"] },
	);
	expect(helpers.end).toHaveBeenCalledWith("café 界");
	completion.resolve({ reason: "exited", code: 0 });
	await copying;
	expect(helpers.exec).not.toHaveBeenCalled();
});

it.each([
	["plain ASCII", "clip.exe"],
	["café 界", "wl-copy"],
])("preserves %s when PowerShell fails", async (input, fallback) => {
	helpers.wait.mockResolvedValueOnce({ reason: "exited", code: 1 });
	await copyToClipboard(input);
	expect(helpers.spawn.mock.calls.map(([command]) => command)).toEqual(["powershell.exe", fallback]);
	expect(helpers.end).toHaveBeenLastCalledWith(input);
});

it.each([
	["linux", true],
	["linux", false],
	["darwin", false],
	["win32", false],
] as const)("uses only OSC 52 over SSH on %s (WSL: %s) even with a graphical display", async (platform, wsl) => {
	helpers.platform.mockReturnValue(platform);
	helpers.wsl.mockReturnValue(wsl);
	vi.stubEnv("SSH_CONNECTION", "remote session");
	const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	await copyToClipboard("text");
	expect(write).toHaveBeenCalledWith("\x1b]52;c;dGV4dA==\x07");
	await expect(copyToClipboard("a".repeat(100_000))).rejects.toThrow("Failed to copy to clipboard");
	expect(helpers.setText).not.toHaveBeenCalled();
	expect(helpers.spawn).not.toHaveBeenCalled();
	expect(helpers.exec).not.toHaveBeenCalled();
});

it("uses asynchronous xclip and xsel when Wayland is unavailable", async () => {
	helpers.wsl.mockReturnValue(false);
	vi.stubEnv("WAYLAND_DISPLAY", undefined);
	helpers.wait.mockResolvedValueOnce({ reason: "timeout", code: null });
	await copyToClipboard("X11 text");
	const options = { detached: false, stdio: ["pipe", "ignore", "ignore"] };
	expect(helpers.spawn).toHaveBeenNthCalledWith(1, "xclip", ["-selection", "clipboard"], options);
	expect(helpers.spawn).toHaveBeenNthCalledWith(2, "xsel", ["--clipboard", "--input"], options);
	expect(helpers.exec).not.toHaveBeenCalled();
});

it("aborts an older PowerShell copy before starting the newer write and skips stale fallbacks", async () => {
	const first = Promise.withResolvers<{ reason: "aborted"; code: null }>();
	helpers.wait.mockReturnValueOnce(first.promise);
	const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	const older = copyToClipboard("older");
	const signal = helpers.wait.mock.calls[0]![1].signal as AbortSignal;
	const newer = copyToClipboard("newer");
	expect(signal.aborted).toBe(true);
	expect(helpers.end.mock.calls).toEqual([["older"]]);
	first.resolve({ reason: "aborted", code: null });
	await Promise.all([older, newer]);
	expect(helpers.spawn.mock.calls.map(([command]) => command)).toEqual(["powershell.exe", "powershell.exe"]);
	expect(helpers.end.mock.calls).toEqual([["older"], ["newer"]]);
	expect(write).not.toHaveBeenCalled();
});

it("waits for a native write and skips superseded queued requests", async () => {
	helpers.platform.mockReturnValue("darwin");
	const first = Promise.withResolvers<void>();
	helpers.setText.mockReturnValueOnce(first.promise);
	const older = copyToClipboard("first");
	const skipped = copyToClipboard("second");
	const newest = copyToClipboard("third");
	expect(helpers.setText.mock.calls).toEqual([["first"]]);
	first.resolve();
	await Promise.all([older, skipped, newest]);
	expect(helpers.setText.mock.calls).toEqual([["first"], ["third"]]);
});

it("treats SSH_TTY alone as remote for both copy and paste", async () => {
	helpers.platform.mockReturnValue("darwin");
	vi.stubEnv("SSH_TTY", "/dev/pts/1");
	const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	await copyToClipboard("text");
	expect(write).toHaveBeenCalledWith("\x1b]52;c;dGV4dA==\x07");
	await expect(readClipboardText()).resolves.toBeNull();
	expect(helpers.setText).not.toHaveBeenCalled();
	expect(helpers.getText).not.toHaveBeenCalled();
	expect(helpers.spawn).not.toHaveBeenCalled();
	expect(helpers.exec).not.toHaveBeenCalled();
});

function mockRead(chunks: Buffer[], terminal: { reason: string; code: number | null } = { reason: "exited", code: 0 }) {
	helpers.platform.mockReturnValue("darwin");
	const stdout = Readable.from(chunks);
	helpers.spawn.mockReturnValue({ stdout });
	helpers.wait.mockImplementation(async () => {
		try {
			await finished(stdout);
		} catch {
			// A bounded reader can close the pipe before EOF.
		}
		return terminal;
	});
	return stdout;
}

it("reads UTF-8 across stdout chunks through an asynchronous clipboard helper", async () => {
	const bytes = Buffer.from("a界b\n");
	mockRead([bytes.subarray(0, 2), bytes.subarray(2)]);
	await expect(readClipboardText()).resolves.toBe("a界b\n");
	expect(helpers.spawn).toHaveBeenCalledExactlyOnceWith("pbpaste", [], {
		detached: false,
		stdio: ["ignore", "pipe", "ignore"],
	});
	expect(helpers.wait).toHaveBeenCalledWith(expect.anything(), {
		timeoutMs: 3000,
		killGraceMs: 500,
		signal: expect.any(AbortSignal),
	});
	expect(helpers.exec).not.toHaveBeenCalled();
});

it.each([
	{ reason: "timeout", code: null },
	{ reason: "exited", code: 1 },
])("discards partial clipboard output on $reason with code $code", async (terminal) => {
	mockRead([Buffer.from("partial")], terminal);
	await expect(readClipboardText()).resolves.toBeNull();
});

it("closes stdout and aborts a clipboard reader that exceeds the byte limit", async () => {
	const stdout = mockRead([Buffer.alloc(10 * 1024 * 1024), Buffer.from("x")]);
	await expect(readClipboardText()).resolves.toBeNull();
	expect(helpers.wait.mock.calls[0]![1].signal.aborted).toBe(true);
	expect(stdout.destroyed).toBe(true);
});
