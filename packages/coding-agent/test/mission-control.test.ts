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

function fixture(initialWorker?: LaneRecord) {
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
		fullWidth: true,
		initialWorker,
		keybindings: new KeybindingsManager(),
		snapshot: () => ({ laneRecords: lanes, items: [] }),
		onClose,
		onSwitchChat,
		requestRender: vi.fn(),
		viewportRows: () => 18,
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
	expect(f.overlay.capturesMouse).toBe(false);
	expect(f.draw(32)).toContain("Shared checkout");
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
