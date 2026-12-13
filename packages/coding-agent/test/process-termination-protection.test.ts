import type { SpawnSyncReturns } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	collectProtectedProcessIds,
	createProcessTerminationProtectionReader,
	type ProcessParentRecord,
	parseLinuxProcessStat,
} from "../src/kernel/reliability/process-termination-protection.ts";
import { killTreeNow } from "../src/kernel/reliability/process-tree.ts";

const { snapshot } = vi.hoisted(() => ({ snapshot: vi.fn() }));
vi.mock(import("node:child_process"), async (load) => ({ ...(await load()), spawnSync: snapshot }));

const SELF = 41_000;
const PARENT = 40_999;
const GRANDPARENT = 40_998;
const properties = ["platform", "pid", "ppid"] as const;
const descriptors = properties.map((key) => [key, Object.getOwnPropertyDescriptor(process, key)!] as const);

beforeEach(() => {
	Object.defineProperty(process, "platform", { value: "win32" });
	Object.defineProperty(process, "pid", { value: SELF });
	Object.defineProperty(process, "ppid", { value: PARENT });
	snapshot.mockReset().mockImplementation(() => {
		throw new Error("Unexpected process observation");
	});
	vi.spyOn(process, "kill").mockImplementation(() => {
		throw new Error("No test may signal a real process");
	});
});

afterEach(() => {
	for (const [key, descriptor] of descriptors) Object.defineProperty(process, key, descriptor);
	vi.restoreAllMocks();
});

function observed(stdout: string, error?: NodeJS.ErrnoException): SpawnSyncReturns<string> {
	return {
		pid: 42_000,
		output: [null, stdout, ""],
		stdout,
		stderr: "",
		status: error ? null : 0,
		signal: null,
		...(error ? { error } : {}),
	};
}

function windowsRows(rows: readonly ProcessParentRecord[]): string {
	return JSON.stringify(rows.map(({ pid, parentPid }) => ({ ProcessId: pid, ParentProcessId: parentPid })));
}

function lineage(parentPid = PARENT): string {
	return windowsRows([
		{ pid: SELF, parentPid },
		{ pid: parentPid, parentPid: GRANDPARENT },
		{ pid: GRANDPARENT, parentPid: 0 },
	]);
}

it("refuses a PID-only termination when its Windows ancestry snapshot times out without signaling", () => {
	const timeout = Object.assign(new Error("simulated observer timeout"), { code: "ETIMEDOUT" });
	snapshot.mockReturnValue(observed("", timeout));
	expect(killTreeNow(50_000)).toEqual({
		success: false,
		error: expect.stringContaining("Process ancestry snapshot failed: ETIMEDOUT (limit 5000ms)"),
	});
	expect(process.kill).not.toHaveBeenCalled();
	expect(snapshot).toHaveBeenCalledOnce();
	expect(snapshot).toHaveBeenCalledWith(
		expect.stringMatching(/WindowsPowerShell[/\\]v1\.0[/\\]powershell\.exe$/),
		expect.arrayContaining(["-NonInteractive", "-Command"]),
		expect.objectContaining({ timeout: 5_000, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }),
	);
});

it("retries failed observations and caches only a successful unchanged host identity", () => {
	const read = createProcessTerminationProtectionReader();
	const diagnostic = vi.fn();
	snapshot
		.mockReturnValueOnce(observed("", Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })))
		.mockReturnValueOnce(observed(lineage()));
	expect(read(diagnostic)).toBeUndefined();
	const protectedIds = read(diagnostic);
	expect(protectedIds).toEqual(new Set([1, SELF, PARENT, GRANDPARENT]));
	expect(read()).toBe(protectedIds);
	expect(snapshot).toHaveBeenCalledTimes(2);
	expect(diagnostic).toHaveBeenCalledExactlyOnceWith("Process ancestry snapshot failed: ETIMEDOUT (limit 5000ms)");

	Object.defineProperty(process, "ppid", { value: PARENT - 10 });
	snapshot.mockReturnValue(observed(lineage(PARENT - 10)));
	expect(read()).toEqual(new Set([1, SELF, PARENT - 10, GRANDPARENT]));
	expect(snapshot).toHaveBeenCalledTimes(3);
	Object.defineProperty(process, "pid", { value: SELF + 10 });
	expect(read(diagnostic)).toBeUndefined();
	expect(snapshot).toHaveBeenCalledTimes(4);
});

it.each([
	["malformed JSON", "{", "malformed JSON"],
	["an object instead of a table", '{"ProcessId":41000,"ParentProcessId":40999}', "row count or shape"],
	["an empty table", "[]", "row count or shape"],
	["a malformed Windows row", '[{"ProcessId":41000,"ParentProcessId":"40999"}]', "malformed Windows row"],
	[
		"a duplicate PID",
		windowsRows([
			{ pid: SELF, parentPid: PARENT },
			{ pid: SELF, parentPid: 0 },
		]),
		"duplicate PID",
	],
	["an invalid PID", windowsRows([{ pid: -1, parentPid: 0 }]), "invalid or duplicate PID"],
	["a missing self record", windowsRows([{ pid: PARENT, parentPid: 0 }]), "missing or malformed"],
	["a self-referential host", windowsRows([{ pid: SELF, parentPid: SELF }]), "missing or malformed"],
	["a changed host parent", windowsRows([{ pid: SELF, parentPid: PARENT - 10 }]), "parent mismatch"],
	["a malformed parent PID", windowsRows([{ pid: SELF, parentPid: -1 }]), "missing or malformed"],
])("keeps %s unavailable and leaves the next observation eligible", (_label, stdout, reason) => {
	const read = createProcessTerminationProtectionReader();
	const diagnostic = vi.fn();
	snapshot.mockReturnValueOnce(observed(stdout)).mockReturnValueOnce(observed(lineage()));
	expect(read(diagnostic)).toBeUndefined();
	expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining(reason));
	expect(read()).toEqual(new Set([1, SELF, PARENT, GRANDPARENT]));
	expect(snapshot).toHaveBeenCalledTimes(2);
	expect(process.kill).not.toHaveBeenCalled();
});

it.each([
	["an absent historical creator", [{ pid: SELF, parentPid: PARENT }]],
	[
		"a creator PID recycled into its own child",
		[
			{ pid: SELF, parentPid: PARENT },
			{ pid: PARENT, parentPid: SELF },
		],
	],
	[
		"a creator PID recycled into itself",
		[
			{ pid: SELF, parentPid: PARENT },
			{ pid: PARENT, parentPid: PARENT },
		],
	],
])("ends at %s only after a complete valid Windows table", (_label, rows) => {
	snapshot.mockReturnValue(observed(windowsRows(rows)));
	expect(createProcessTerminationProtectionReader()()).toEqual(new Set([1, SELF, PARENT]));
	expect(snapshot).toHaveBeenCalledOnce();
	expect(process.kill).not.toHaveBeenCalled();
});

it("retains POSIX process groups and refuses an unavailable ancestor instead of ending its chain", () => {
	Object.defineProperty(process, "platform", { value: "darwin" });
	const read = createProcessTerminationProtectionReader();
	const diagnostic = vi.fn();
	snapshot.mockReturnValueOnce(observed(`${SELF} ${PARENT} 40000\n${PARENT} 0 39999\n`));
	expect(read()).toEqual(new Set([1, SELF, 40_000, PARENT, 39_999]));
	expect(snapshot).toHaveBeenCalledWith(
		"/bin/ps",
		["-axo", "pid=,ppid=,pgid="],
		expect.objectContaining({ timeout: 2_000 }),
	);
	Object.defineProperty(process, "ppid", { value: PARENT - 10 });
	snapshot.mockReturnValue(observed(`${SELF} ${PARENT - 10} 40000\n`));
	expect(read(diagnostic)).toBeUndefined();
	expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("missing or malformed"));
});

it("collects each ancestor once, rejects cycles and refuses paths beyond its generation bound", () => {
	const read = vi.fn((pid: number): ProcessParentRecord => ({ pid, parentPid: pid - 1, groupId: pid + 100 }));
	expect(collectProtectedProcessIds(4, 3, read)).toEqual(new Set([1, 4, 104, 3, 103, 2, 102]));
	expect(read.mock.calls).toEqual([[4], [3], [2]]);
	const diagnostic = vi.fn();
	expect(
		collectProtectedProcessIds(4, 3, (pid) => ({ pid, parentPid: pid === 4 ? 3 : 4 }), diagnostic),
	).toBeUndefined();
	expect(diagnostic).toHaveBeenCalledWith("Process ancestry contains a cycle at PID 4");
	read.mockClear();
	expect(collectProtectedProcessIds(1_000, 999, read, diagnostic)).toBeUndefined();
	expect(read).toHaveBeenCalledTimes(128);
	expect(diagnostic).toHaveBeenCalledWith("Process ancestry exceeded 128 generations");
});

it("parses Linux process identity through parentheses in names and rejects malformed stat fields", () => {
	const fields = ["S", "20", "30", "40", ...Array<string>(15).fill("0"), "123456789"];
	const stat = `10 (worker (phase) ended)) ${fields.join(" ")}`;
	expect(parseLinuxProcessStat(10, stat)).toEqual({
		pid: 10,
		parentPid: 20,
		groupId: 30,
		sessionId: 40,
		startTime: "123456789",
	});
	expect(parseLinuxProcessStat(11, stat)).toBeUndefined();
	expect(parseLinuxProcessStat(10, "10 (worker) S 20 30 40")).toBeUndefined();
	expect(parseLinuxProcessStat(10, stat.replace(" S ", " ? "))).toBeUndefined();
	expect(parseLinuxProcessStat(10, stat.replace("123456789", "-1"))).toBeUndefined();
});
