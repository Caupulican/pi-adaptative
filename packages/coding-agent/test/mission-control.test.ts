import { stripVTControlCharacters } from "node:util";
import { createEmptyUsage } from "@caupulican/pi-ai";
import { visibleWidth } from "@caupulican/pi-tui";
import { beforeAll, expect, it, vi } from "vitest";
import type { LaneRecord } from "../src/core/autonomy/lane-tracker.ts";
import type { WorkerOperatorInspection } from "../src/core/delegation/worker-operator.ts";
import { setInterfaceLanguage } from "../src/core/language/interface-text.ts";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime.ts";
import { KeybindingsManager } from "../src/core/util/keybindings.ts";
import { AgentsOverlay } from "../src/modes/interactive/components/agents-overlay.ts";
import type { MissionControlPort } from "../src/modes/interactive/components/mission-control.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

beforeAll(() => {
	setInterfaceLanguage("en");
	initTheme("dark");
});

function lane(name: string): LaneRecord {
	return {
		type: "worker",
		laneId: name,
		agentId: name,
		attemptId: `${name}-1`,
		status: "running",
		agentStatus: "active",
		label: name,
		modelRef: "local/test",
		costUsd: 0.12,
	};
}

function fixture(initialWorker?: LaneRecord, viewportRows = 18) {
	const lanes = [lane("Parser"), lane("Reviewer")];
	if (initialWorker) lanes.unshift(initialWorker);
	const onClose = vi.fn();
	const onSwitchChat = vi.fn();
	const unsubscribe = vi.fn();
	let notify: (records: readonly LaneRecord[]) => void = () => {};
	const command = vi.fn<MissionControlPort["command"]>(() => ({ accepted: true }));
	const inspect = vi.fn<MissionControlPort["inspect"]>(
		(target, cursor = 0) =>
			({
				node: { target, title: target.taskId, status: "running", agentStatus: "active" },
				isolation: "shared",
				writePaths: ["src/parser.ts"],
				readPaths: [],
				toolNames: ["read"],
				changedFiles: ["src/modified.ts"],
				artifacts: [],
				transcript: {
					agentId: target.agentId,
					cursor,
					resumeCursor: cursor + 1,
					nextCursor: cursor ? undefined : 1,
					omittedMessages: 0,
					serializedBytes: 256,
					messages: [
						{
							role: "assistant",
							api: "openai-responses",
							provider: "openai",
							model: "test",
							usage: createEmptyUsage(),
							stopReason: "stop",
							timestamp: 0,
							content: [
								{ type: "thinking", thinking: "NEVER SHOW" },
								{ type: "text", text: cursor ? "second page" : "first page\x1b]2;title injection\x07" },
							],
						},
					],
				},
			}) satisfies WorkerOperatorInspection,
	);
	const nav = {
		targets: [{ bindingId: "displayed", laneId: "external", jobId: "job", agentId: "review", label: "Reviewer" }],
		focusLane: vi.fn<NonNullable<ReturnType<MissionControlPort["navigation"]>>["focusLane"]>(async () => {}),
		canReturn: false,
		returnToCaller: vi.fn(async () => {}),
	};
	const control: MissionControlPort = {
		sessionId: "session",
		command,
		inspect,
		navigation: () => nav,
		subscribe: (listener) => {
			notify = listener;
			return unsubscribe;
		},
		projection: () =>
			({
				agents: { Parser: {}, Reviewer: { parentAgentId: "Parser" } },
				attempts: {},
			}) as unknown as TaskRuntimeProjection,
	};
	const overlay = new AgentsOverlay({
		control,
		initialWorker,
		keybindings: new KeybindingsManager(),
		snapshot: () => ({ laneRecords: lanes, items: [] }),
		onClose,
		onSwitchChat,
		requestRender: vi.fn(),
		viewportRows: () => viewportRows,
	});
	const draw = (width = 94) => {
		const rows = overlay.render(width);
		expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true);
		return rows.map(stripVTControlCharacters).join("\n");
	};
	const press = (...keys: string[]) => {
		for (const key of keys) overlay.handleInput(key);
	};
	return {
		draw,
		press,
		notify: () => notify(lanes),
		lanes,
		inspect,
		command,
		nav,
		overlay,
		onClose,
		onSwitchChat,
		unsubscribe,
	};
}

it("opens the selected child, pages a sanitized transcript, preserves selection and returns to Work", () => {
	const f = fixture();
	expect(f.draw()).toMatch(/Mission Control[\s\S]+Parser[\s\S]+ {2}└─.*Reviewer/);
	expect(f.inspect).not.toHaveBeenCalled();
	f.press("\x1b[B", "\r");
	expect(f.draw()).toContain("Shared checkout");
	expect(f.draw()).toContain("src/modified.ts");
	expect(f.draw()).toContain("first page");
	expect(f.draw()).not.toMatch(/NEVER SHOW|title injection/);
	expect(f.inspect).toHaveBeenCalledTimes(1);
	expect(f.inspect.mock.calls[0][0]).toEqual({
		sessionId: "session",
		taskId: "Reviewer",
		agentId: "Reviewer",
		attemptId: "Reviewer-1",
	});
	f.press("\x1b[C");
	expect(f.draw()).toContain("second page");
	f.press("\x1b[D");
	expect(f.draw()).toContain("first page");
	f.press("\x1b");
	expect(f.draw()).toMatch(/▸.*Reviewer/);
	expect(f.unsubscribe).toHaveBeenCalledOnce();
	f.press("\t");
	expect(f.draw()).toContain("Work");
	f.press("c");
	expect(f.onSwitchChat).toHaveBeenCalledOnce();
	expect(f.onClose).toHaveBeenCalledOnce();
});

it("keeps the tree and Work tab in agreement through suspension and resume admission", () => {
	const f = fixture();
	f.lanes[0].waitReason = "write_reservation: /private/path (since 12:00)";
	for (const hold of ["suspended", "resuming"] as const) {
		f.lanes[0].agentStatus = hold;
		const tree = f.draw();
		expect(tree).toContain("1 running");
		expect(tree).toContain(hold);
		f.press("\r");
		expect(f.draw()).toContain(hold);
		f.press("\x1b");
		f.press("\t");
		const work = f.draw();
		expect(work).toContain("1 running");
		expect(work).toContain(`1 ${hold}`);
		expect(work).toContain("waiting for files another worker is writing");
		expect(work).not.toContain("/private/path");
		f.press("\t");
	}
	f.lanes[0].agentStatus = "active";
	expect(f.draw()).toContain("2 running");
	f.press("\t");
	expect(f.draw()).not.toMatch(/suspended|resuming|waiting for files/);
	f.overlay.dispose();
});

it("refreshes a leased inspector when execution starts without a binding or lane status change", () => {
	const f = fixture();
	f.lanes[0].workerWait = "leased";
	expect(f.draw()).toContain("1 running");
	f.press("\r");
	expect(f.draw()).toContain("leased");
	delete f.lanes[0].workerWait;
	f.notify();
	expect(f.inspect).toHaveBeenCalledTimes(2);
	expect(f.draw()).not.toContain("leased");
	f.press("\x1b");
	expect(f.draw()).toContain("2 running");
	f.overlay.dispose();
});

it("offers queued workers messages while keeping unsupported interruption out of the inspector", () => {
	const f = fixture();
	f.lanes[0] = { ...f.lanes[0], status: "queued", agentStatus: "registered" };
	const inspect = f.inspect.getMockImplementation()!;
	f.inspect.mockImplementation((target, cursor) => {
		const detail = inspect(target, cursor);
		return { ...detail, node: { ...detail.node, status: "queued", agentStatus: "registered" } };
	});
	f.draw();
	f.press("\r");
	expect(f.draw()).toContain("M message");
	expect(f.draw()).not.toContain("I interrupt");
	f.press("i", "\r");
	expect(f.command).not.toHaveBeenCalled();
	f.press("m", "x", "\r");
	expect(f.command).toHaveBeenCalledWith(expect.anything(), { action: "steer", message: "x" });
});

it("follows only the successor returned by the operator's accepted message to an idle worker", () => {
	const f = fixture();
	f.lanes[0] = { ...f.lanes[0], status: "succeeded", agentStatus: "registered" };
	const inspect = f.inspect.getMockImplementation()!;
	f.inspect.mockImplementation((target, cursor) => {
		const detail = inspect(target, cursor);
		return {
			...detail,
			node: {
				...detail.node,
				status: target.attemptId === "Parser-1" ? "completed" : "running",
				agentStatus: "registered",
			},
		};
	});
	f.command.mockImplementationOnce(() => {
		const record = { ...f.lanes[0], laneId: "next-task", attemptId: "Parser-2", status: "running" as const };
		f.lanes[0] = record;
		return { accepted: true, record };
	});
	f.draw();
	f.press("\r", "m", "x", "\r");
	expect(f.draw()).not.toContain("assignment changed");
	expect(f.inspect).toHaveBeenLastCalledWith(
		expect.objectContaining({ taskId: "next-task", agentId: "Parser", attemptId: "Parser-2" }),
		0,
	);
	f.press("m", "y", "\r");
	expect(f.command).toHaveBeenLastCalledWith(expect.objectContaining({ attemptId: "Parser-2" }), {
		action: "steer",
		message: "y",
	});
	f.lanes[0] = { ...f.lanes[0], attemptId: "Parser-unrelated" };
	expect(f.draw()).toContain("assignment changed");
	f.press("m", "z", "\r");
	expect(f.command).toHaveBeenCalledTimes(2);
});

it("keeps worker input out of chat shortcuts, confirms interruption, and rejects commands after replacement", () => {
	const f = fixture();
	f.draw();
	f.press("\r", "m", "c", "h", "e", "c", "k", "\r");
	expect(f.command).toHaveBeenCalledWith(expect.objectContaining({ attemptId: "Parser-1" }), {
		action: "steer",
		message: "check",
	});
	expect(f.onSwitchChat).not.toHaveBeenCalled();
	f.press("i");
	expect(f.draw()).toContain("confirm");
	f.press("\x1b");
	expect(f.command).toHaveBeenCalledTimes(1);
	f.press("i", "\r");
	expect(f.command).toHaveBeenLastCalledWith(expect.anything(), { action: "interrupt" });
	f.press("m", "x");
	f.lanes[0] = { ...f.lanes[0], attemptId: "Parser-2" };
	expect(f.draw()).toContain("assignment changed");
	f.press("\r", "i", "\r");
	expect(f.command).toHaveBeenCalledTimes(2);
});

it("uses painted tree coordinates, discards drags and a stale mouse-up, and accepts an unchanged click", () => {
	const f = fixture();
	const down = "\x1b[<0;7;4M",
		up = "\x1b[<0;7;4m";
	f.draw(42);
	expect(f.overlay.capturesMouse).toBe(true);
	f.press(down, "\x1b[<32;8;4M", up, down);
	f.lanes[0] = { ...f.lanes[0], attemptId: "Parser-2" };
	f.draw(42);
	f.press(up);
	expect(f.inspect).not.toHaveBeenCalled();
	f.press(down, up);
	expect(f.inspect.mock.calls[0][0].attemptId).toBe("Parser-2");
	expect(f.overlay.capturesMouse).toBe(true);
	expect(f.draw(32)).toContain("Shared checkout");
});

it("anchors an empty Work overlay for a worker that arrives before the operator switches to the tree", () => {
	const lanes: LaneRecord[] = [];
	const inspectWorker = vi.fn();
	const showOverlay = vi.fn((_overlay: AgentsOverlay, _options: unknown) => ({ hide: vi.fn() }));
	const mode = Object.create(InteractiveMode.prototype) as { toggleAgentsOverlay(): void };
	Object.assign(mode, {
		hasHumanAudience: true,
		keybindings: new KeybindingsManager(),
		ui: { terminal: { rows: 18 }, requestRender: vi.fn(), showOverlay },
		runtimeHost: {
			sessionManager: { getSessionId: () => "session" },
			session: {
				getLaneRecords: () => lanes,
				backgroundLanes: { getTaskRuntimeSnapshot: () => undefined },
				onLaneRecordsChanged: () => vi.fn(),
				inspectWorker,
			},
		},
		activityLaneSnapshot: () => ({ laneRecords: lanes }),
	});
	mode.toggleAgentsOverlay();
	const [overlay, options] = showOverlay.mock.calls[0]!;
	try {
		expect(options).toMatchObject({ anchor: "top-left", width: "100%" });
		const draw = () => overlay.render(80).map(stripVTControlCharacters);
		expect(draw().join("\n")).toContain("No goal");
		expect(overlay.capturesMouse).toBe(true);
		lanes.push(lane("Late arrival"));
		expect(draw().join("\n")).toContain("Tab");
		overlay.handleInput("\t");
		expect(draw()[3]).toContain("Late arrival");
		overlay.handleInput("\x1b[<0;7;4M");
		overlay.handleInput("\x1b[<0;7;4m");
		expect(inspectWorker).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ attemptId: "Late arrival-1" }),
			0,
		);
	} finally {
		overlay.dispose();
	}
});

it("scrolls the overview and worker transcript without leaking mouse reports into a message", () => {
	const f = fixture(undefined, 9);
	const down = "\x1b[<65;7;5M";
	const up = "\x1b[<64;7;5M";
	f.lanes.push(...Array.from({ length: 6 }, (_, i) => lane(`Task ${i}`)));
	f.draw();
	f.press("\t");
	const overview = f.draw();
	expect(f.overlay.capturesMouse).toBe(true);
	f.press(down);
	expect(f.draw()).not.toBe(overview);
	f.press(up);
	expect(f.draw()).toBe(overview);
	f.press("\t", "\r");
	expect(f.draw()).not.toContain("first page");
	f.press(down);
	expect(f.draw()).toContain("first page");
	f.press("m", "a", up, "b", "\r");
	expect(f.command).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: "Parser" }), {
		action: "steer",
		message: "ab",
	});
});

it("pins Herdr focus to its displayed binding, aborts on dismissal and never sends a worker command", async () => {
	const f = fixture({ ...lane("external"), type: "managed-worker" });
	expect(f.draw()).toContain("open pane");
	f.press("f");
	await Promise.resolve();
	const signal = f.nav.focusLane.mock.calls[0]?.[1];
	expect(f.nav.focusLane).toHaveBeenCalledWith("external", expect.any(AbortSignal), "displayed");
	f.nav.targets[0].bindingId = "replaced";
	f.press("f");
	expect(f.draw()).toContain("assignment changed");
	f.press("\x1b");
	expect(signal?.aborted).toBe(true);
	expect(f.nav.focusLane).toHaveBeenCalledOnce();
	expect(f.command).not.toHaveBeenCalled();
	expect(f.inspect).not.toHaveBeenCalled();
});

it("picks up a late Herdr binding once and refuses to follow a replacement", async () => {
	const f = fixture();
	const arriving = f.nav.targets.pop()!;
	f.lanes.splice(0, f.lanes.length, { ...lane("external"), type: "managed-worker" });
	f.draw();
	f.press("\r");
	expect(f.draw()).not.toContain("open pane");
	f.press("f");
	expect(f.nav.focusLane).not.toHaveBeenCalled();
	f.nav.targets.push(arriving);
	expect(f.draw()).toContain("open pane");
	f.press("f");
	await Promise.resolve();
	expect(f.nav.focusLane).toHaveBeenCalledWith("external", expect.any(AbortSignal), arriving.bindingId);
	f.nav.targets[0] = { ...arriving, bindingId: "replacement" };
	expect(f.draw()).toContain("assignment changed");
	f.press("f");
	expect(f.nav.focusLane).toHaveBeenCalledOnce();
	f.overlay.dispose();
});

it("uses the existing work inspector and chat shortcut when no workers are present", () => {
	const f = fixture();
	f.lanes.length = 0;
	expect(f.draw()).toContain("No goal");
	f.press("\r");
	expect(f.onSwitchChat).toHaveBeenCalledOnce();
});

it("keeps managed names distinct and refreshes only for changes to the inspected worker", () => {
	const f = fixture();
	f.lanes.push({ ...lane("external"), agentId: "Parser", type: "managed-worker" });
	expect(f.draw()).toContain("external");
	f.press("\r");
	f.lanes[1].costUsd = 0.95;
	f.notify();
	expect(f.inspect).toHaveBeenCalledTimes(1);
	f.lanes[0].agentStatus = "suspended";
	const detail = f.inspect.mock.results[0].value as WorkerOperatorInspection;
	f.inspect.mockReturnValueOnce({ ...detail, node: { ...detail.node, status: "suspended" } });
	f.notify();
	expect(f.inspect).toHaveBeenCalledTimes(2);
	expect(f.draw()).toContain("R resume");
	f.press("r", "\r");
	expect(f.command).toHaveBeenCalledWith(expect.objectContaining({ agentId: "Parser" }), { action: "resume" });
	f.press("\x1b");
	expect(f.draw()).toContain("suspended");
});
