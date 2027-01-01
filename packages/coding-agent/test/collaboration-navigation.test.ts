import { EventEmitter } from "node:events";
import { type FSWatcher, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { piCollaborationExtension } from "../src/core/collaboration/extension.ts";
import { HerdrBackend } from "../src/core/collaboration/herdr-backend.ts";
import { type CollaborationJob, collaborationLaneId } from "../src/core/collaboration/job-record.ts";
import { CollaborationJobStore } from "../src/core/collaboration/job-store.ts";
import {
	CollaborationNavigation,
	collaborationNavigationForSession,
	registerCollaborationNavigation,
} from "../src/core/collaboration/navigation.ts";

import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../src/core/extensions/types.ts";

const lane = collaborationLaneId("job", "review");

function fixture(onAgentRead?: (signal?: AbortSignal) => void) {
	const caller = { pane_id: "root", terminal_id: "t1", workspace_id: "ws", tab_id: "tab" };
	const worker = { ...caller, pane_id: "worker", terminal_id: "t2" };
	const native = { ...worker, name: "reviewer", agent: "codex", agent_status: "working", revision: 1 };
	const job: CollaborationJob = {
		version: 1,
		id: "job",
		parentSessionId: "session",
		controller: { parentSessionId: "session", generation: 1 },
		placement: "current-pane",
		callerPaneId: caller.pane_id,
		callerTerminalId: caller.terminal_id,
		callerWorkspaceId: caller.workspace_id,
		callerTabId: caller.tab_id,
		socketPath: resolve("session.sock"),
		binPath: resolve("herdr"),
		sessionName: "session",
		cwd: process.cwd(),
		title: "Review",
		createdAt: 1,
		deadlineSeconds: 60,
		variables: {},
		metadata: {},
		dismissed: false,
		mailbox: { messages: [], receipts: [] },
		agents: [
			{
				id: "review",
				name: "Reviewer",
				provider: native.agent,
				cwd: process.cwd(),
				args: [],
				env: {},
				profile: { identity: "review", allowedTools: [], writePaths: [] },
				paneId: worker.pane_id,
				terminalId: worker.terminal_id,
				backendName: native.name,
				status: "running",
				turn: 1,
				turnId: "review-turn",
				notifiedTurn: 0,
				prompt: "Review",
				evidence: "",
			},
		],
	};
	const focused: string[] = [];
	const focusReply = vi.fn((pane: typeof caller) => ({ type: "pane_info", pane: { ...pane, focused: true } }));
	const beforeRead = vi.fn<() => void>();
	const close = vi.fn();
	const backend = new HerdrBackend({
		shared: true,
		socketPath: job.socketPath,
		executable: "herdr",
		run: async (_, args, options) => {
			expect(args).toEqual(["agent", "get", "reviewer"]);
			onAgentRead?.(options.signal);
			if (options.signal?.aborted) return { code: null, reason: "aborted", stdout: "", stderr: "" };
			const result = { type: "agent_info", agent: native };
			return { code: 0, reason: "exited", stdout: JSON.stringify({ result }), stderr: "" };
		},
		connect: async () => ({
			close,
			onEvent: () => () => {},
			async request(method, params) {
				const pane = params.pane_id === "worker" ? worker : caller;
				expect(params).toEqual({ pane_id: pane.pane_id });
				if (method === "pane.focus") {
					focused.push(pane.pane_id);
					return focusReply(pane);
				}
				expect(method).toBe("pane.get");
				beforeRead();
				return { type: "pane_info", pane: { ...pane, focused: focused.at(-1) === pane.pane_id } };
			},
		}),
	});
	const verify = vi.spyOn(backend, "verifyCallerPane").mockResolvedValue(true);
	const load = vi.fn((id: string) => {
		expect(id).toBe(job.id);
		return structuredClone(job);
	});
	const connect = vi.fn(async (_job: CollaborationJob, create?: boolean) => {
		expect(create).toBe(false);
		return backend;
	});
	const nav = new CollaborationNavigation({ load }, connect);
	nav.refresh([job]);
	return { nav, job, focusReply, load, connect, native, worker, caller, focused, beforeRead, close, verify };
}

it("lists cached targets without I/O and focuses only the verified worker and its original caller", async () => {
	const { nav, job, load, connect, focused, close, verify } = fixture();
	expect(nav.targets).toMatchObject([{ laneId: lane, label: "Reviewer" }]);
	expect(load).not.toHaveBeenCalled();
	expect(connect).not.toHaveBeenCalled();
	await nav.focusLane(lane);
	expect(nav.canReturn).toBe(true);
	job.agents[0].closed = true;
	nav.refresh([job]);
	expect(nav.targets).toHaveLength(0);
	await nav.returnToCaller();
	expect(nav.canReturn).toBe(false);
	expect(focused).toEqual(["worker", "root"]);
	expect(close).toHaveBeenCalledTimes(2);
	expect(verify).toHaveBeenCalledTimes(2);
});

it("omits detached, incomplete, stopping and dismissed targets and refuses unknown lanes", async () => {
	const { nav, job, connect } = fixture();
	for (const changed of [
		{ ...job, placement: "managed-workspace" as const },
		{ ...job, callerTerminalId: undefined },
		{ ...job, agents: [{ ...job.agents[0], stopping: true }] },
		{ ...job, dismissed: true },
	]) {
		nav.refresh([changed]);
		expect(nav.targets).toHaveLength(0);
		await expect(nav.focusLane(lane)).rejects.toThrow();
	}
	expect(connect).not.toHaveBeenCalled();
});

it.each(["controller", "name", "provider", "socket", "caller", "pane", "abort", "dispose"])(
	"never focuses after a preflight change to %s",
	async (scenario) => {
		const { nav, native, job, verify, worker, beforeRead, focused } = fixture();
		const abort = new AbortController();
		if (scenario === "name") job.agents[0].backendName = "replacement";
		if (scenario === "provider") native.agent = "claude";
		if (scenario === "socket") job.socketPath = resolve("other.sock");
		if (scenario === "caller") verify.mockResolvedValue(false);
		beforeRead.mockImplementationOnce(() => {
			if (scenario === "controller") job.controller!.generation++;
			if (scenario === "pane") worker.terminal_id = "replacement";
			if (scenario === "abort") abort.abort();
			if (scenario === "dispose") nav.dispose();
		});
		await expect(nav.focusLane(lane, abort.signal)).rejects.toThrow();
		expect(focused).toEqual([]);
		expect(nav.canReturn).toBe(false);
	},
);

it.each(["occupant", "controller", "provider"])(
	"reports a post-focus %s change as uncertain without replay",
	async (scenario) => {
		const { nav, job, native, worker, beforeRead, focused, close } = fixture();
		beforeRead
			.mockImplementationOnce(() => {})
			.mockImplementationOnce(() => {
				if (scenario === "occupant") worker.terminal_id = "replacement";
				if (scenario === "controller") job.controller!.generation++;
				if (scenario === "provider") native.agent = "claude";
			});
		await expect(nav.focusLane(lane)).rejects.toMatchObject({ delivery: "unknown" });
		expect(nav.canReturn).toBe(true);
		expect(focused).toEqual(["worker"]);
		expect(close).toHaveBeenCalledOnce();
	},
);

it("serializes navigation and refuses to return to a replacement caller", async () => {
	const { nav, caller, focused } = fixture();
	const first = nav.focusLane(lane);
	await expect(nav.focusLane(lane)).rejects.toThrow(/in progress/);
	await first;
	caller.terminal_id = "replacement";
	await expect(nav.returnToCaller()).rejects.toMatchObject({ code: "occupant_changed", delivery: "not-submitted" });
	expect(focused).toEqual(["worker"]);
});

it("keeps a replacement session registered when the old extension disposes late", async () => {
	const old = fixture();
	const current = fixture();
	const removeOld = registerCollaborationNavigation("session", old.nav);
	const removeCurrent = registerCollaborationNavigation("session", current.nav);
	try {
		removeOld();
		expect(collaborationNavigationForSession("session")).toBe(current.nav);
		await expect(old.nav.focusLane(lane)).rejects.toThrow();
		expect(old.focused).toEqual([]);
	} finally {
		removeCurrent();
	}
	expect(collaborationNavigationForSession("session")).toBeUndefined();
});

it("rejects a refreshed lane's prior pane token before resolving any backend", async () => {
	const { nav, job, connect } = fixture();
	const id = nav.targets[0]!.bindingId;
	nav.refresh([job]);
	expect(nav.targets[0]?.bindingId).toBe(id);
	job.agents[0]!.terminalId = "other";
	nav.refresh([job]);
	await expect(nav.focusLane(lane, undefined, id)).rejects.toMatchObject({ delivery: "not-submitted" });
	expect(connect).not.toHaveBeenCalled();
});

it("refuses focus and return after a job is recreated with the same occupants and controller", async () => {
	const { nav, job, focused } = fixture();
	await nav.focusLane(lane);
	job.createdAt++;
	await expect(nav.focusLane(lane)).rejects.toMatchObject({ code: "navigation_changed" });
	await expect(nav.returnToCaller()).rejects.toMatchObject({ code: "navigation_changed" });
	expect(focused).toEqual(["worker"]);
});

it("does not confirm focus from a reply naming a different terminal or an unfocused pane", async () => {
	for (const change of [{ terminal_id: "foreign" }, { focused: false }]) {
		const { nav, focusReply, worker, focused } = fixture();
		focusReply.mockReturnValueOnce({ type: "pane_info", pane: { ...worker, focused: true, ...change } });
		await expect(nav.focusLane(lane)).rejects.toMatchObject({ delivery: "unknown" });
		expect(focused).toEqual(["worker"]);
	}
});

it.each([1, 2])("passes inspector cancellation into native read %i without replaying focus", async (cancelAt) => {
	const lifetime = new AbortController();
	let reads = 0;
	const { nav, focused } = fixture((signal) => {
		if (++reads === cancelAt) {
			lifetime.abort();
			expect(signal?.aborted).toBe(true);
		}
	});
	const focus = nav.focusLane(lane, lifetime.signal);
	await expect(focus).rejects.toMatchObject({ code: "aborted" });
	expect(reads).toBe(cancelAt);
	expect(focused).toEqual(cancelAt === 1 ? [] : ["worker"]);
	expect(nav.canReturn).toBe(cancelAt === 2);
});

it("publishes the current pane list before synchronous tool completion without a watcher event", async () => {
	const { job } = fixture();
	const stateDirectory = mkdtempSync(join(tmpdir(), "navigation-"));
	const ctx = {
		sessionManager: { getSessionId: () => job.parentSessionId },
		ui: { notify: vi.fn() },
	} as unknown as ExtensionContext;
	let dispose: (() => void) | undefined;
	let execute!: ToolDefinition["execute"];
	const pi = {
		on: vi.fn(),
		onDispose: (close: () => void) => {
			dispose = close;
		},
		registerCommand: vi.fn(),
		registerTool: (tool: ToolDefinition) => {
			execute = tool.execute;
		},
	} as unknown as ExtensionAPI;
	const list = () => execute("list", { action: "list_jobs" }, undefined, undefined, ctx);
	try {
		piCollaborationExtension(pi, {
			stateDirectory,
			watch: () => Object.assign(new EventEmitter(), { close: vi.fn() }) as unknown as FSWatcher,
			backend: async () => {
				throw new Error("Listing must never launch or contact a backend.");
			},
		});
		await list();
		await setImmediate(); // Let startup recovery settle with the original empty store.
		const nav = collaborationNavigationForSession(job.parentSessionId);
		expect(nav?.targets).toEqual([]);
		new CollaborationJobStore(stateDirectory, job.parentSessionId).create(job);
		expect(nav?.targets).toEqual([]);
		const result = list();
		expect(nav?.targets).toMatchObject([{ laneId: lane, label: "Reviewer" }]);
		await result;
	} finally {
		dispose?.();
		rmSync(stateDirectory, { recursive: true, force: true });
	}
	expect(collaborationNavigationForSession(job.parentSessionId)).toBeUndefined();
});
