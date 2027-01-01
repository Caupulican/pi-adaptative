/** Verifies the Workbench's single status row, its live clock, and the priority of actionable states. */
import { stripVTControlCharacters } from "node:util";
import { type AssistantMessage, createEmptyUsage } from "@caupulican/pi-ai";
import { Container, Text, type TUI, visibleWidth } from "@caupulican/pi-tui";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { interfaceText, setInterfaceLanguage } from "../src/core/language/interface-text.ts";
import { createVersionedMessageHistory } from "../src/kernel/message-revision.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { deriveSessionWorkState } from "../src/kernel/session-work-state.ts";
import { ActivityLaneComponent, RUNTIME_TURN_ACTIVITY_ID } from "../src/modes/interactive/components/activity-lane.ts";
import { ACTIVITY_FRAME_MS } from "../src/modes/interactive/components/activity-status-animation.ts";
import { renderDecisionList } from "../src/modes/interactive/components/decision-graph-list.ts";
import { buildDecisionGraphModel } from "../src/modes/interactive/components/decision-graph-model.ts";
import { FooterComponent } from "../src/modes/interactive/components/footer.ts";
import {
	buildOperatorPovSegments,
	layoutOperatorPovSegments,
	OperatorPovBarComponent,
	type OperatorPovSource,
} from "../src/modes/interactive/components/operator-pov-bar.ts";
import { WorkbenchComponent } from "../src/modes/interactive/components/workbench.ts";
import { countWorkerStates } from "../src/modes/interactive/components/worker-display.ts";
import { QueuedMessageController, type QueuedMessageHost } from "../src/modes/interactive/queued-message-controller.ts";
import { RuntimeStatusController } from "../src/modes/interactive/runtime-status-controller.ts";
import { WorkbenchViewProjection } from "../src/modes/interactive/workbench-view-projection.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";
import { theme } from "../src/presentation/theme-model.ts";

beforeAll(() => {
	setInterfaceLanguage("en");
	initTheme("dark");
});

let now: number;
let lane: ActivityLaneComponent;
beforeEach(() => {
	now = 1000;
	lane = new ActivityLaneComponent(
		theme,
		() => {},
		2000,
		() => now,
	);
});
afterEach(() => lane.dispose());

function startTurn(): void {
	lane.start({ id: RUNTIME_TURN_ACTIVITY_ID, kind: "runtime", label: interfaceText().frame.working.workingMessage });
	now += 3000;
}

function makePovSource(
	override: Partial<ReturnType<OperatorPovSource["getProjection"]>> = {},
	sourceOverrides: Partial<OperatorPovSource> = {},
): OperatorPovSource {
	return {
		getProjection: () => ({
			schema_version: "1.0",
			objective_id: "session",
			has_goal: false,
			title: "",
			phase: "build",
			phase_index: 3,
			phase_count: 6,
			current_action: interfaceText().status.operatorTurn,
			why: "",
			health: "normal",
			control: { owner: "root", state: "executing" },
			active_actors: [],
			proof: { satisfied: 0, total: 0, failing: 0, pending: 0 },
			...override,
		}),
		getRouteSnapshot: () => ({
			rootModel: null,
			activeModel: null,
			source: "direct",
			tier: null,
			risk: null,
			reasonCode: null,
			switched: false,
		}),
		getSemanticPlaneHealth: () => ({ state: "ok" }),
		getCostSummary: () => ({
			currentCost: 1.23,
			ownCost: 1.23,
			subagentCost: 0,
			subagentReports: 0,
			historySummaryCost: 0,
			historySummaryReports: 0,
		}),
		isUsingSubscription: () => false,
		...sourceOverrides,
	};
}

function statusBar(
	override: Partial<ReturnType<OperatorPovSource["getProjection"]>> = {},
	indicator?: (width: number) => readonly string[],
	sourceOverrides: Partial<OperatorPovSource> = {},
): OperatorPovBarComponent {
	const segments = buildOperatorPovSegments(makePovSource(override, sourceOverrides));
	return new OperatorPovBarComponent(
		() => segments,
		() => {},
		() => lane.readStatusRow(indicator, sourceOverrides.getSessionWorkState?.()),
	);
}

it.each([false, true])(
	"keeps the nudge distinct from passive workers and the next owner turn (loader %s)",
	(loader) => {
		const container = new Container();
		const runtime = new RuntimeStatusController({
			ui: { requestRender: vi.fn() } as unknown as TUI,
			statusContainer: container,
			activityLane: lane,
			hasHumanAudience: true,
			isStreaming: () => true,
			isThinkingHidden: () => true,
		});
		if (loader) runtime.setWorkingIndicator({ frames: ["*"] });
		const state = (epoch?: number, nudge = false) =>
			deriveSessionWorkState({
				sessionId: "root",
				epoch,
				isStreaming: !!epoch,
				hasSubmissionLease: !!epoch,
				isRunActive: !!epoch,
				isProactiveAngleActive: nudge,
				isRetrying: false,
				isCompacting: false,
				hasRunningWorker: true,
			});
		let work = state();
		const row = (width = 100) =>
			stripVTControlCharacters(
				statusBar({}, (limit) => container.render(limit), { getSessionWorkState: () => work }).render(width)[0]!,
			);
		runtime.syncForegroundActivity(work);
		expect(row()).toContain("Waiting for subagents");
		lane.updateCanonical("root", { laneRecords: [{ laneId: "one", type: "worker", status: "running" }] });
		expect(row()).toContain("Waiting for subagents");
		expect(row(20)).toContain("Waiting");
		work = state(1, true);
		runtime.syncForegroundActivity(work, true);
		const message = assistant(0, 0);
		message.content.push({ type: "thinking", thinking: "hidden" });
		runtime.updateRuntimeStatus(message);
		expect(row()).toContain("Nudging the agent…");
		message.content.push({ type: "text", text: "no_additional_angle", textSignature: '{"phase":"commentary"}' });
		runtime.updateRuntimeStatus(message);
		expect(row()).toContain("Nudging the agent…");
		expect(row()).not.toMatch(/no_additional_angle|Waiting for subagents|Thinking/);
		expect(row(20)).toContain("Nudging");
		now += 60_000;
		if (!loader) expect(row(10)).toContain("Nudg");
		runtime.syncForegroundActivity({ ...work, sessionId: "other" });
		expect(row()).toContain("Nudging the agent…");
		runtime.syncForegroundActivity(work);
		lane.updateCanonical("root", { laneRecords: [{ laneId: "one", type: "worker", status: "running" }] });
		work = state();
		runtime.syncForegroundActivity(work);
		expect(row()).toContain("Waiting for subagents");
		expect(row()).not.toContain("Nudging");
		work = state(2);
		runtime.syncForegroundActivity(work, true);
		expect(row()).toContain("Working");
		expect(row()).not.toMatch(/Nudging|Waiting for subagents/);
		runtime.syncForegroundActivity(state());
	},
);

it.each(["stacked", "columns"] as const)("uses one status row in the %s layout", (layout) => {
	const editor = new Container();
	editor.addChild(new Text("Editor", 0, 0));
	const view = new WorkbenchComponent({
		conversation: new Container(),
		editor,
		dock: [],
		operatorStatus: statusBar(),
		brand: "Pi",
		viewportRows: () => 20,
	});
	view.setExecution(new Text("Log", 0, 0));
	if (layout === "columns") view.toggleLayout();
	startTurn();

	const rows = view.render(100).map(stripVTControlCharacters);
	const editorIndex = rows.findIndex((line) => line.trim() === "Editor");
	expect(rows).toHaveLength(20);
	expect(rows.filter((line) => line.includes("Working"))).toHaveLength(1);
	expect(rows[editorIndex - 1]).toBe(` ${stripVTControlCharacters(statusBar().render(98)[0]!)} `);
	expect(rows[editorIndex - 1]).toContain("Working (3s)");
	expect(rows[editorIndex - 1]).toContain("$1.230");
	expect(rows[editorIndex - 2]).toMatch(/^[─┴]+$/);
	expect(view.hitTest(1, editorIndex - 2)).toBe("other");
	expect(rows.join("\n")).not.toContain(interfaceText().status.operatorTurn);
});

it("releases worker clocks through a hold and clears the wait on admission and termination", () => {
	const worker = {
		laneId: "parse",
		type: "worker",
		label: "Parser",
		status: "running",
		agentStatus: "active",
		startedAt: new Date(now).toISOString(),
	} as const;
	lane.updateCanonical("root", { laneRecords: [worker] });
	expect(lane.getItems()[0].startedAt).toBe(now);
	for (const hold of ["suspended", "resuming", "leased", "verification"] as const) {
		now += 10_000;
		const label = hold === "verification" ? "awaiting verification" : hold;
		const lanes = [
			hold === "suspended" || hold === "resuming"
				? { ...worker, agentStatus: hold }
				: { ...worker, workerWait: hold },
		];
		lane.updateCanonical("root", { laneRecords: lanes });
		expect(lane.getItems()[0]).toMatchObject({ status: "waiting", phase: hold });
		expect(lane.getItems()[0].startedAt).toBeUndefined();
		const source = makePovSource({}, { getWorkerCounts: () => countWorkerStates(lanes) });
		const badge = buildOperatorPovSegments(source).find((segment) => segment.id === "workers");
		expect(badge).toMatchObject({ value: `⚙ 1 ${label}`, tone: "warning" });
		const [line] = statusBar().render(100).map(stripVTControlCharacters);
		expect(line).toContain(label);
		expect(line).not.toMatch(/queued|running|\(\d+s\)/i);
		const graph = buildDecisionGraphModel({
			projection: source.getProjection(),
			route: source.getRouteSnapshot(),
			health: source.getSemanticPlaneHealth(),
			// A closed dispatch gives the graph work to display without adding an open stage clock.
			stageLog: {
				loop: 1,
				entries: [{ stage: "dispatch", enteredAt: 500, endedAt: 1000, loop: 1 }],
				stages: [{ stage: "dispatch", passes: 1, elapsedMs: 500, loop: 1 }],
			},
			receipts: { actions: 0, fileEffects: 0, failures: 0 },
			evaluations: [],
			lanes,
			plan: [],
			checks: [],
			backgroundTools: [],
			nowMs: now,
		});
		expect(graph.hasRunningClock).toBe(false);
		expect(graph.participants.find((p) => p.id === "parse")).toMatchObject({ running: false, queued: false, hold });
		const graphText = renderDecisionList(graph, 70).rows.map(stripVTControlCharacters).join("\n");
		expect(graphText).toContain(label);
		expect(graphText).toContain("orchestrating 1 subagent");
		expect(graphText).toContain("◌");
	}
	lane.updateCanonical("root", { laneRecords: [{ ...worker, startedAt: new Date(now).toISOString() }] });
	expect(lane.getItems()[0]).toMatchObject({ status: "active", tag: "agent running", startedAt: now });
	expect(lane.getItems()[0].phase).toBeUndefined();
	lane.updateCanonical("root", { laneRecords: [{ ...worker, status: "succeeded", agentStatus: "registered" }] });
	expect(lane.getItems()).toEqual([]);
});

it("uses the current assignment once while a previous result awaits independent verification", () => {
	const prior = {
		type: "worker",
		laneId: "prior",
		agentId: "same",
		status: "running",
		agentStatus: "suspended",
		workerWait: "verification",
	} as const;
	const next = { ...prior, laneId: "next", workerWait: "suspended" } as const;
	const retired = { ...next, laneId: "retired", agentStatus: "retired" } as const;
	for (const laneRecords of [
		[prior, next],
		[next, prior],
		[retired, prior, next],
	]) {
		lane.updateCanonical("root", { laneRecords });
		expect(lane.getItems().map((item) => item.id)).toEqual(["worker:next"]);
		expect(countWorkerStates(laneRecords)).toMatchObject({ running: 0, suspended: 1, verification: 0 });
	}
	lane.updateCanonical("root", { laneRecords: [prior, retired] });
	expect(lane.getItems().map((item) => item.id)).toEqual(["worker:prior"]);
	expect(lane.getItems()[0].phase).toBe("verification");
	lane.updateCanonical("root", { laneRecords: [retired] });
	expect(lane.getItems()).toEqual([]);
	const legacy = makePovSource({}, { getWorkerCounts: () => ({ running: 1, queued: 2 }) });
	expect(buildOperatorPovSegments(legacy).find((segment) => segment.id === "workers")?.value).toBe(
		"⚙ 1 running · 2 queued",
	);
});

it("names the single foreground tool without replacing the turn clock or repeating the tool count", () => {
	startTurn();
	lane.start({ id: "tool:1", kind: "tool", label: "Bash", tag: "bash" });
	const [row] = statusBar().render(80).map(stripVTControlCharacters);
	expect(row).toContain("Bash (3s)");
	expect(row).not.toContain("1 bash");
});

it("keeps the live clock at narrow widths and keeps a blocker ahead of telemetry", () => {
	startTurn();
	const [live] = statusBar().render(20).map(stripVTControlCharacters);
	const [blocked] = statusBar({ phase: "blocked", why: "Approval needed" }).render(20).map(stripVTControlCharacters);
	expect(live).toContain("Working (3s)");
	expect(blocked).toContain("BLOCKED");
	expect(visibleWidth(live!)).toBeLessThanOrEqual(20);
	expect(visibleWidth(blocked!)).toBeLessThanOrEqual(20);
});

it("shows idle and blocked states without inventing a live clock", () => {
	const [idle] = statusBar({
		phase: "understand",
		control: { owner: "root", state: "deciding" },
		current_action: "Ready for instructions",
	})
		.render(80)
		.map(stripVTControlCharacters);
	const [blocked] = statusBar({ phase: "blocked", why: "Approval needed" }).render(80).map(stripVTControlCharacters);
	expect(idle).toContain("Ready for instructions");
	expect(idle).not.toMatch(/\(\d+s\)/);
	expect(blocked).toContain("BLOCKED");
	expect(blocked).toContain("Approval needed");
});

it("reads the clock again on each render and fits the status to the available width", () => {
	startTurn();
	const bar = statusBar();
	const [first] = bar.render(80).map(stripVTControlCharacters);
	now += 2000;
	const [later] = bar.render(80).map(stripVTControlCharacters);
	expect(first).toContain("Working (3s)");
	expect(later).toContain("Working (5s)");
	for (const width of [4, 12, 20, 40, 80, 120]) {
		const rows = bar.render(width);
		expect(rows).toHaveLength(1);
		expect(visibleWidth(rows[0]!)).toBeLessThanOrEqual(width);
	}
});

it("uses a compatibility working indicator in place of the usual activity label", () => {
	startTurn();
	const rows = statusBar({}, () => ["", "\x1b[90m \x1b[0m", "Custom extension activity", "Wrapped line"])
		.render(80)
		.map(stripVTControlCharacters);
	expect(rows).toHaveLength(1);
	expect(rows[0]).toContain("Custom extension activity");
	expect(rows[0]).not.toContain("Wrapped line");
	expect(rows[0]).not.toContain("Working (3s)");
	expect(rows[0]).not.toContain(interfaceText().status.operatorTurn);
});

it("ignores a blank compatibility indicator", () => {
	const indicator = () => ["", "\x1b[90m \x1b[0m"];
	expect(lane.readStatusRow(indicator)).toBeUndefined();
	startTurn();
	const [row] = statusBar({}, indicator).render(80).map(stripVTControlCharacters);
	expect(row).toContain("Working (3s)");
	expect(row).toContain("$1.230");
});

it("paints subsecond animation frames without requesting a fresh session sample", () => {
	vi.useFakeTimers();
	vi.stubEnv("PI_REDUCE_MOTION", "0");
	vi.setSystemTime(1000);
	const requestRender = vi.fn();
	const clockedLane = new ActivityLaneComponent(theme, requestRender, 2000, () => Date.now());
	try {
		clockedLane.start({ id: RUNTIME_TURN_ACTIVITY_ID, kind: "runtime", label: "Working" });
		requestRender.mockClear();
		vi.advanceTimersByTime(ACTIVITY_FRAME_MS);
		expect(requestRender.mock.calls).toEqual([["presentation"]]);
		vi.advanceTimersByTime(1000);
		expect(requestRender.mock.calls.filter(([kind]) => kind === undefined)).toHaveLength(1);
	} finally {
		clockedLane.dispose();
		vi.unstubAllEnvs();
		vi.useRealTimers();
	}
});

it("shows the input wait only once and retains the queued-message hint", () => {
	startTurn();
	lane.syncHumanInputActivity({ requestId: "1", waiting: true });
	lane.wait({ id: "queue:messages", kind: "queue", label: "1 queued · send now" });
	const bar = statusBar({ control: { owner: "user", state: "awaiting_user" } });
	const [row] = bar.render(80).map(stripVTControlCharacters);
	expect(row).toContain("Awaiting you (3s)");
	expect(row).toContain("1 queued · send now");
	expect(row).not.toContain("NEEDS INPUT");
});

function pendingQueue() {
	const keys = { submit: "Ctrl+G", edit: "Alt+X", draft: "" };
	const session = {
		isCompacting: false,
		isStreaming: true,
		isRetrying: false,
		getSteeringMessages: () => ["first"],
		getFollowUpMessages: () => ["later"],
		getQueuedExtensionCommands: () => ["/example"],
	};
	const controller = new QueuedMessageController({
		session,
		runtimeHost: { isReplacing: false },
		editor: { getText: () => keys.draft },
		pendingMessagesContainer: new Container(),
		pendingBashComponents: [],
		activityLane: lane,
		getAppKeyDisplay: (key: string) =>
			key === "tui.input.submit" ? keys.submit : key === "app.message.dequeue" ? keys.edit : "",
	} as unknown as QueuedMessageHost);
	controller.updatePendingMessagesDisplay();
	return { session, keys, controller };
}

it("keeps complete queue actions beside a long review, even when the cost breakdown must yield", () => {
	startTurn();
	pendingQueue();
	const review = () => ["Reviewing changes across several long, deeply nested directories"];
	const bar = statusBar({ phase: "verify" }, review);
	for (const width of [40, 60, 80, 120]) {
		const row = stripVTControlCharacters(bar.render(width)[0]!);
		expect(row).toContain("Review");
		expect(row).toContain("Queued 3 · Ctrl+G send now");
		expect(visibleWidth(row)).toBeLessThanOrEqual(width);
	}
	const wide = stripVTControlCharacters(bar.render(260)[0]!);
	expect(wide).toContain("1 steering → next model turn");
	expect(wide).toContain("1 follow-up → after this run");
	expect(wide).toContain("1 command → after this run");
	expect(wide).toContain("Ctrl+G send now · Alt+X edit");
	expect(wide).toContain("$1.230");
	const blocked = statusBar({ phase: "blocked", why: "Approval needed" }, review);
	expect(stripVTControlCharacters(blocked.render(52)[0]!)).toContain("Queued 3 · Ctrl+G send now");
	expect(stripVTControlCharacters(blocked.render(52)[0]!)).toContain("BLOCKED");
	expect(stripVTControlCharacters(blocked.render(20)[0]!)).toContain("BLOCKED");
});

it("rechecks the root draft, bindings and compaction on each paint without rereading queued text", () => {
	startTurn();
	const { session, keys } = pendingQueue();
	const getSteering = vi.spyOn(session, "getSteeringMessages");
	const bar = statusBar();
	const row = () => stripVTControlCharacters(bar.render(80)[0]!);
	expect(row()).toContain("Ctrl+G send now");
	keys.draft = "another request";
	expect(row()).not.toContain("send now");
	keys.draft = "  ";
	keys.submit = "Enter";
	expect(row()).toContain("Enter send now");
	for (const compacting of [true, false, true]) {
		session.isCompacting = compacting;
		expect(row().includes("Enter send now")).toBe(!compacting);
		expect(row()).toContain("Queued 3");
	}
	session.isCompacting = false;
	session.isStreaming = false;
	expect(row()).not.toContain("send now");
	const busy = { phase: "foreground_preparing" as const, foregroundBusy: true };
	expect(stripVTControlCharacters(lane.readStatusRow(undefined, busy)!.render(80))).toContain("Enter send now");
	session.isRetrying = true;
	expect(row()).toContain("Enter send now");
	keys.submit = "";
	expect(row()).not.toContain("send now");
	expect(row()).toContain("Alt+X edit");
	keys.edit = "";
	expect(row()).not.toContain("edit");
	lane.setRootChatActive(false);
	expect(row()).not.toContain("Queued");
	expect(getSteering).not.toHaveBeenCalled();
});

it("keeps cancel and failure labels while only offering actions that apply to the queue", () => {
	startTurn();
	const { session, controller } = pendingQueue();
	const bar = statusBar();
	const row = () => stripVTControlCharacters(bar.render(64)[0]!);
	const retry = interfaceText().notices.retryCountdown(1, 3, 5, "esc");
	lane.start({ id: "worker:one", kind: "worker", label: "Review" });
	lane.wait({ id: "runtime:retry", kind: "runtime", label: retry });
	expect(row()).toContain(retry);
	expect(row()).toContain("Ctrl+G send now");
	lane.remove("runtime:retry");
	session.isCompacting = true;
	const label = interfaceText().notices.compactingContext(interfaceText().notices.toCancel("esc"));
	lane.start({ id: "runtime:compaction", kind: "runtime", label });
	expect(row()).toContain(label);
	expect(row()).toContain("Queued 3");
	expect(row()).not.toContain("send now");
	session.isCompacting = false;
	expect(row()).not.toContain("send now");
	lane.remove("runtime:compaction");
	lane.remove("worker:one");
	session.getSteeringMessages = () => [];
	controller.updatePendingMessagesDisplay();
	expect(row()).toContain("Queued 2 · Ctrl+G send now");
	session.getFollowUpMessages = () => [];
	controller.updatePendingMessagesDisplay();
	expect(row()).toContain("Queued 1");
	expect(row()).toContain("Alt+X edit");
	expect(row()).not.toContain("send now");
	lane.finish(RUNTIME_TURN_ACTIVITY_ID, "failure", {
		id: RUNTIME_TURN_ACTIVITY_ID,
		kind: "runtime",
		label: "Turn failed",
	});
	const failed = row();
	expect(failed).toContain("Turn failed");
	expect(failed).toContain("Queued 1 · Alt+X edit");
	expect(failed).not.toContain("send now");
	expect(visibleWidth(failed)).toBeLessThanOrEqual(64);
	session.getQueuedExtensionCommands = () => [];
	controller.updatePendingMessagesDisplay();
	expect(row()).not.toContain("Queued");
});

it("fits the translated queue count and remapped action before long delivery descriptions", async () => {
	await setInterfaceLanguage("pt-BR");
	try {
		startTurn();
		pendingQueue();
		const row = stripVTControlCharacters(statusBar().render(48)[0]!);
		expect(row).toContain("Na fila 3 · Ctrl+G envia agora");
		expect(visibleWidth(row)).toBeLessThanOrEqual(48);
	} finally {
		await setInterfaceLanguage("en");
	}
});

it("renders session tokens, combined cache hit/countdown, autonomy, and extension chips without overflowing narrow widths", () => {
	startTurn();
	const sourceOverrides: Partial<OperatorPovSource> = {
		getCostSummary: () => ({ ...makePovSource().getCostSummary(), sessionTokens: { input: 12_400, output: 3_200 } }),
		getCacheHitPercent: () => 85,
		getCacheRemainingMs: () => 270_000,
		getAutonomyStatus: () => "  Goal:\tactive\n\x07 | Lanes: 1  ",
		getExtensionStatuses: () =>
			new Map([
				["auto-learn", "(learning) scan"],
				["mcp", "\x1b[31mmcp:2\x1b[0m"],
				["empty", "   \n "],
			]),
	};
	const segments = buildOperatorPovSegments(makePovSource({}, sourceOverrides), { omitContext: true });
	expect(segments.find((segment) => segment.id === "ctx")).toBeUndefined();
	expect(segments.find((segment) => segment.id === "tokens")).toMatchObject({
		value: "↑12k ↓3.2k",
		compact: "↑12k↓3.2k",
		dropOrder: 22,
	});
	expect(segments.find((segment) => segment.id === "cache")).toMatchObject({
		value: "cache 85% ◷ 4:30",
		compact: "85% ◷4:30",
		dropOrder: 18,
	});
	expect(segments.find((segment) => segment.id === "autonomy")).toMatchObject({
		value: "Goal: active | Lanes: 1",
		dropOrder: 13,
	});
	expect(segments.find((segment) => segment.id === "extensions")).toMatchObject({
		value: "learn:scan · mcp:2",
		dropOrder: 12,
	});

	const widePlain = layoutOperatorPovSegments(segments, 160, { plain: true });
	expect(widePlain).toContain("↑12k ↓3.2k");
	expect(widePlain).toContain("cache 85% ◷ 4:30");
	expect(widePlain).toContain("Goal: active | Lanes: 1");
	expect(widePlain).toContain("learn:scan · mcp:2");

	const bar = statusBar({}, undefined, sourceOverrides);
	const [row120] = bar.render(120).map(stripVTControlCharacters);
	expect(row120).toContain("↑12k ↓3.2k");
	expect(row120).toMatch(/85% ◷ ?4:30/);
	const cacheSegments = segments.filter((segment) => segment.id === "cache");
	expect(layoutOperatorPovSegments(cacheSegments, 53, { plain: true })).toContain("85% ◷4:30");
	for (const width of [20, 40, 60, 80, 120, 160]) {
		const [row] = bar.render(width);
		expect(visibleWidth(row!)).toBeLessThanOrEqual(width);
	}
});

it("applies warning tone on expiring cache and omits zero session tokens", () => {
	const warmWarning = buildOperatorPovSegments(
		makePovSource(
			{},
			{
				getCostSummary: () => ({ ...makePovSource().getCostSummary(), sessionTokens: { input: 0, output: 0 } }),
				getCacheHitPercent: () => 85,
				getCacheRemainingMs: () => 45_000,
			},
		),
	);
	expect(warmWarning.find((segment) => segment.id === "tokens")).toBeUndefined();
	expect(warmWarning.find((segment) => segment.id === "cache")).toMatchObject({
		value: "cache 85% ◷ 0:45",
		compact: "85% ◷0:45",
		tone: "warning",
		dropOrder: 18,
	});

	const coldOnly = buildOperatorPovSegments(makePovSource({}, { getCacheRemainingMs: () => 0 }));
	expect(coldOnly.find((segment) => segment.id === "cache")).toMatchObject({
		value: `◷ ${interfaceText().frame.operator.cacheCold}`,
		dropOrder: 18,
	});
});

it("keeps the rendered projection until the next immediate stale sample publishes", () => {
	vi.useFakeTimers();
	const compose = vi.fn(() => ({ sample: 1 }));
	const publish = vi.fn();
	const projection = new WorkbenchViewProjection({ requestedRevision: () => 0, compose, publish });
	try {
		expect(projection.read()).toBeUndefined();
		vi.advanceTimersByTime(0);
		const first = projection.read();
		expect(first).toEqual({ sample: 1 });
		compose.mockReturnValue({ sample: 2 });
		projection.markStale();
		expect(projection.read()).toBe(first);
		expect(projection.read()).toBe(first);
		expect(compose).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(0);
		expect(projection.read()).toEqual({ sample: 2 });
		expect(publish).toHaveBeenCalledTimes(2);
	} finally {
		projection.reset();
		vi.useRealTimers();
	}
});

function assistant(input: number, cacheRead: number): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		model: "fixture",
		provider: "anthropic",
		content: [],
		stopReason: "stop",
		timestamp: 1,
		usage: { ...createEmptyUsage(), input, cacheRead },
	};
}

function usageFooter(
	state: { messages: unknown[] },
	sessionManager: { getEntryCount(): number; getEntries(): unknown[] },
) {
	type Args = ConstructorParameters<typeof FooterComponent>;
	return new FooterComponent({ state } as Args[0], { sessionManager } as Args[1], {} as Args[2]);
}

it("refreshes the footer when the session changes compaction without a selector event", () => {
	type Args = ConstructorParameters<typeof FooterComponent>;
	const session = {
		autoCompactionEnabled: true,
		state: { messages: [] },
		getContextUsage: () => undefined,
		getSelfCompactionView: () => ({ contextWindow: 0 }),
		getCostSummary: () => ({}),
	};
	const services = {
		sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd()),
		settingsManager: { getCostGuardSettings: () => ({ enabled: false }) },
	};
	const data = {
		getAvailableProviderCount: () => 0,
		getGitBranch: () => null,
		getAutonomyStatus: () => undefined,
		getExtensionStatuses: () => new Map(),
	};
	const footer = new FooterComponent(
		session as unknown as Args[0],
		services as unknown as Args[1],
		data as unknown as Args[2],
	);
	const label = interfaceText().frame.footer.autoCompaction;
	const rev = footer.renderRevision;
	expect(footer.render(180).join(" ")).toContain(label);
	session.autoCompactionEnabled = false;
	expect(footer.renderRevision).not.toBe(rev);
	expect(footer.render(180).join(" ")).not.toContain(label);
});

it("keeps the prior cache hit rate through streaming placeholders and reuses persisted usage by entry count", () => {
	const state = { messages: [assistant(20, 80), assistant(0, 0)] };
	const entries = [{ type: "message", message: assistant(15, 85) }];
	const getEntries = vi.fn(() => entries);
	const footer = usageFooter(state, { getEntries, getEntryCount: () => entries.length });
	expect(footer.cacheHitPercent(true)).toBe(80);
	expect(getEntries).not.toHaveBeenCalled();
	state.messages = [assistant(0, 0)];
	expect(footer.cacheHitPercent(true)).toBe(85);
	state.messages[0] = assistant(0, 0);
	expect(footer.cacheHitPercent(true)).toBe(85);
	expect(getEntries).toHaveBeenCalledOnce();
	entries.push({ type: "message", message: assistant(40, 60) });
	expect(footer.cacheHitPercent(true)).toBe(60);
	expect(getEntries).toHaveBeenCalledTimes(2);
	state.messages[0]!.usage.input = 10;
	expect(footer.cacheHitPercent(true)).toBeUndefined();
	expect(getEntries).toHaveBeenCalledTimes(2);
});

it("reads persisted usage on the active sibling branch at the same entry count", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
	const fork = manager.appendMessage({ role: "user", content: "fork", timestamp: 0 });
	const left = manager.appendMessage(assistant(20, 80));
	manager.branch(fork);
	const right = manager.appendMessage(assistant(65, 35));
	const entryCount = manager.getEntryCount();
	const getBranch = vi.spyOn(manager, "getBranch");
	const footer = usageFooter({ messages: createVersionedMessageHistory() }, manager);
	expect(footer.cacheHitPercent(true)).toBe(35);
	expect(footer.cacheHitPercent(true)).toBe(35);
	expect(getBranch).toHaveBeenCalledTimes(1);
	manager.branch(left);
	expect(manager.getEntryCount()).toBe(entryCount);
	expect(footer.cacheHitPercent(true)).toBe(80);
	manager.branch(right);
	expect(footer.cacheHitPercent(true)).toBe(35);
	expect(getBranch).toHaveBeenCalledTimes(3);
});

it("resamples replaced non-tail assistant usage in an untracked transcript", () => {
	const sample = assistant(20, 80);
	const state = { messages: [sample, { role: "toolResult" }] };
	const getEntries = vi.fn(() => []);
	const footer = usageFooter(state, { getEntries, getEntryCount: () => 0 });
	expect(footer.cacheHitPercent(true)).toBe(80);
	sample.usage = assistant(60, 40).usage;
	expect(footer.cacheHitPercent(true)).toBe(40);
	expect(getEntries).not.toHaveBeenCalled();
});
