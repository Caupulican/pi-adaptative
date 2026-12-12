import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { startInteractiveTools } from "../src/modes/interactive/startup-checks.ts";
import * as commands from "../src/utils/child-process.ts";
import * as tools from "../src/utils/tools-manager.ts";

vi.mock(import("../src/utils/child-process.ts"), async (load) => ({
	...(await load()),
	runBoundedCommand: vi.fn(),
}));
vi.mock(import("../src/utils/tools-manager.ts"), async (load) => {
	const real = await load();
	return {
		...real,
		getToolPath: vi.fn(real.getToolPath),
		ensureToolWithDiagnostics: vi.fn(real.ensureToolWithDiagnostics),
	};
});

afterEach(() => {
	vi.resetAllMocks();
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

it("cancels an asynchronous fd version probe before trying another command or provisioning", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-startup-"));
	try {
		vi.stubEnv(ENV_AGENT_DIR, dir);
		vi.stubEnv("PI_OFFLINE", "1");
		vi.stubEnv("PATH", "");
		const controller = new AbortController();
		const onDiagnostic = vi.fn();
		const track = vi.fn();
		const probe = vi.mocked(commands.runBoundedCommand).mockImplementation(async () => {
			controller.abort();
			return { code: null, reason: "aborted", stdout: "", stderr: "" };
		});
		await expect(
			tools.ensureToolWithDiagnostics("fd", true, { signal: controller.signal, onDiagnostic, track }),
		).rejects.toMatchObject({
			name: "AbortError",
		});
		expect(probe).toHaveBeenCalledExactlyOnceWith("fd", ["--version"], {
			signal: controller.signal,
			timeoutMs: 5_000,
			onDiagnostic,
		});
		expect(track).toHaveBeenCalledOnce();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("joins probe cleanup on shutdown while shared provisioning remains pending", async () => {
	vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
	const cleanup = Promise.withResolvers<void>();
	const download = Promise.withResolvers<tools.ManagedToolResolution>();
	vi.mocked(tools.getToolPath).mockReturnValue(null);
	const check = vi.mocked(tools.ensureToolWithDiagnostics).mockImplementation(async (tool, _silent, probes) => {
		if (tool === "fd") probes?.track(cleanup.promise);
		return download.promise;
	});
	const warn = vi.fn();
	const write = vi.fn();
	const startup = startInteractiveTools(() => true, vi.fn(), warn, { write });
	await vi.runAllTimersAsync();
	const closed = vi.fn();
	const closing = startup.stop().then(closed);
	check.mock.calls[0]?.[2]?.onDiagnostic("termination unproven");
	expect(write).toHaveBeenCalledExactlyOnceWith(["termination unproven"]);
	await vi.runAllTimersAsync();
	expect(closed).not.toHaveBeenCalled();
	cleanup.resolve();
	await closing;
	expect(closed).toHaveBeenCalledOnce();
	download.resolve({ status: "available", path: "/too-late" });
	await vi.runAllTimersAsync();
	expect(startup.fdPath).toBeUndefined();
	expect(warn).not.toHaveBeenCalled();
});

it("runs no probes when the terminal closes before the first check", async () => {
	vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
	vi.mocked(tools.getToolPath).mockReturnValue(null);
	const check = vi.mocked(tools.ensureToolWithDiagnostics).mockRejectedValue(new Error("unexpected probe"));
	const startup = startInteractiveTools(() => false, vi.fn(), vi.fn());
	await vi.runAllTimersAsync();
	expect(check).not.toHaveBeenCalled();
	await startup.stop();
});

it("keeps the installed fd on a failed update and reports a terminal-safe warning", async () => {
	vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
	vi.mocked(tools.getToolPath).mockReturnValue("/bin/fd");
	vi.mocked(tools.ensureToolWithDiagnostics).mockImplementation(async (tool) =>
		tool === "fd"
			? { status: "unavailable", failureCode: "installation_failed", message: "fd\nfailed" }
			: { status: "available", path: `/bin/${tool}` },
	);
	const refresh = vi.fn();
	const warn = vi.fn();
	const startup = startInteractiveTools(() => true, refresh, warn);
	await vi.runAllTimersAsync();
	expect(startup.fdPath).toBe("/bin/fd");
	expect(warn).toHaveBeenCalledExactlyOnceWith("fd\\x0afailed");
	expect(refresh).not.toHaveBeenCalled();
	await startup.stop();
});

it.each([
	{ installed: null, resolved: "/bin/fd", stop: false, refreshes: 1 },
	{ installed: "/bin/fd", resolved: "/bin/fd", stop: false, refreshes: 0 },
	{ installed: "/bin/fd", resolved: "/managed/fd", stop: false, refreshes: 1 },
	{ installed: null, resolved: "/managed/fd", stop: true, refreshes: 0 },
])(
	"starts autocomplete before tool provisioning and ignores late results ($installed → $resolved, stop=$stop)",
	async ({ installed, resolved, stop, refreshes }) => {
		vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
		const pending = Promise.withResolvers<tools.ManagedToolResolution>();
		const discover = vi.mocked(tools.getToolPath).mockReturnValue(installed);
		const check = vi
			.mocked(tools.ensureToolWithDiagnostics)
			.mockImplementation(async (tool) =>
				tool === "fd" ? pending.promise : { status: "available", path: `/bin/${tool}` },
			);
		const refresh = vi.fn();
		const warn = vi.fn();
		const startup = startInteractiveTools(() => true, refresh, warn);
		try {
			expect(discover).toHaveBeenCalledExactlyOnceWith("fd", { installedOnly: true });
			expect(startup.fdPath).toBe(installed ?? undefined);
			expect(check).not.toHaveBeenCalled();
			await vi.runAllTimersAsync();
			const probes = check.mock.calls[0]?.[2];
			const signal = probes?.signal;
			expect(signal?.aborted).toBe(false);
			expect(check.mock.calls).toEqual(["fd", "rg", "jq", "jscpd", "bw"].map((tool) => [tool, true, probes]));
			if (stop) await startup.stop();
			expect(signal?.aborted).toBe(stop);
			pending.resolve({ status: "available", path: resolved });
			await vi.runAllTimersAsync();
			expect(startup.fdPath).toBe(stop ? undefined : resolved);
			expect(refresh).toHaveBeenCalledTimes(refreshes);
			expect(warn).not.toHaveBeenCalled();
		} finally {
			await startup.stop();
		}
	},
);
