import "./setup-tool-catalog.ts";
import { stripVTControlCharacters } from "node:util";
import { Container, CURSOR_MARKER, Text, type TUI, visibleWidth } from "@caupulican/pi-tui";
import { Type } from "typebox";
import { beforeAll, expect, it, type MockInstance, vi } from "vitest";
import { readCodeModeChangedPaths } from "../src/core/codemode/receipt.ts";
import type { PersistentBotView, PersistentTeamRecord } from "../src/core/delegation/persistent-bot-team-store.ts";
import { createBackgroundToolTerminalMessage } from "../src/core/execution/background-tool-task-controller.ts";
import { PEER_REVIEW_EVIDENCE_SOURCE, PEER_REVIEW_SOURCE } from "../src/core/expert-routing/peer-review-contract.ts";
import { interfaceText, setInterfaceLanguage } from "../src/core/language/interface-text.ts";
import { resolveWorkbenchSettings } from "../src/core/settings/session-runtime-settings.ts";
import { createCodeModeExecuteTool } from "../src/core/tools/codemode.ts";
import type { NestedCallHost } from "../src/core/tools/nested-tool-call.ts";
import { KeybindingsManager } from "../src/core/util/keybindings.ts";
import {
	type AgentMessage,
	type AgentTool,
	captureExecutionContext,
	convertToLlm,
	executionContextScope,
	retainedToolInvocation,
	runAgentLoop,
	stampToolInvocation,
} from "../src/kernel/index.ts";
import { readPreservedExecuteOutcomeDetails } from "../src/kernel/tool-result-events.ts";
import {
	type AgentsOverlaySnapshot,
	buildWorkPanelModel,
	compactWorkPanel,
} from "../src/modes/interactive/components/agents-overlay.ts";
import { BashExecutionComponent } from "../src/modes/interactive/components/bash-execution.ts";
import { drawChatRosterPane } from "../src/modes/interactive/components/chat-roster-pane.ts";
import { renderDecisionList } from "../src/modes/interactive/components/decision-graph-list.ts";
import { type DecisionGraphModel, graphHasContent } from "../src/modes/interactive/components/decision-graph-model.ts";
import { DecisionGraphPane } from "../src/modes/interactive/components/decision-graph-pane.ts";
import { ViewportSelection } from "../src/modes/interactive/components/viewport-selection.ts";
import { WorkbenchComponent, type WorkbenchGeometry } from "../src/modes/interactive/components/workbench.ts";
import {
	fitRow,
	gutter,
	gutterFitRow,
	joinPaneRows,
	paneHeaderRow,
	surfaceGutteredRow,
	surfaceRow,
	WorkbenchPane,
} from "../src/modes/interactive/components/workbench-pane.ts";
import {
	createExecutionPreview,
	createWorkbenchToolPreview,
} from "../src/modes/interactive/components/workbench-tool-preview.ts";
import {
	conversationMessagesForCopy,
	InteractiveLayout,
	type InteractiveLayoutPort,
} from "../src/modes/interactive/interactive-layout.ts";
import {
	buildWorkbenchSections,
	renderRoutingRows,
	WorkbenchController,
	type WorkbenchTeamFacts,
} from "../src/modes/interactive/workbench-controller.ts";
import { WorkspaceObservation } from "../src/modes/interactive/workbench-workspace.ts";
import { workerTitle } from "../src/presentation/plain-text.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";
import { theme } from "../src/presentation/theme-model.ts";
import { calls, ScriptedProvider, text } from "./fixtures/harness/scripted-provider.ts";

beforeAll(() => {
	setInterfaceLanguage("en");
	initTheme("dark");
});

function setup(
	viewportRows = () => 24,
	ports: Partial<ConstructorParameters<typeof WorkbenchController>[1]> = {},
	teams: readonly PersistentTeamRecord[] = [],
	workspace?: WorkspaceObservation,
) {
	const editor = new Container();
	editor.addChild(new Text("Editor", 0, 0));
	const conversation = new Container();
	const view = new WorkbenchComponent({
		conversation,
		editor,
		dock: [],
		brand: "Pi",
		viewportRows,
		chatRoster: () => ({
			activeTarget: { kind: "root" },
			rootModelLabel: "Test model",
			rootRunning: false,
			bots: [],
			lanes: [],
			teams,
		}),
	});
	const saved: WorkbenchGeometry[] = [];
	const controller = new WorkbenchController(
		view,
		{
			keybindings: new KeybindingsManager(),
			isInteractive: () => true,
			requestRender: () => {},
			requestPresentationRender: () => {},
			messages: () => [],
			copy: async () => {},
			notice: () => {},
			geometry: { save: (state) => saved.push(state) },
			...ports,
		},
		workspace,
	);
	return { view, controller, saved, conversation };
}

it("clamps persisted and resized work areas alike but restores invalid settings as automatic", () => {
	const { view } = setup();
	for (const [rows, expected] of [
		[-4, 2],
		[12.9, 12],
		[99, 60],
	] as const) {
		expect(resolveWorkbenchSettings({ workbench: { rows } }).rows).toBe(expected);
		view.resizeUpper(rows);
		expect(view.geometry().rows).toBe(expected);
	}
	for (const rows of [Number.NaN, Infinity, -Infinity]) {
		view.applyGeometry(resolveWorkbenchSettings({ workbench: { rows } }));
		expect(view.geometry().rows).toBe("auto");
	}
	view.resizeUpper(Infinity);
	expect(view.geometry().rows).toBe(60);
});

const model: DecisionGraphModel = {
	objectiveId: "test",
	you: { present: false, waiting: false, asked: 0, answered: 0 },
	decider: { owner: "root", evaluating: undefined, evaluations: 0, doing: "", rootOwned: true },
	stages: [{ stage: "build", totalMs: 250, passMs: 0, passes: 1, current: false, loop: 1, events: [] }],
	loop: 0,
	plan: [{ title: "Inspect the source", status: "active" }],
	checks: [],
	peerFindings: [],
	participants: [],
	routing: [],
	evidence: { actions: 0, fileEffects: 0, failures: 0 },
	goal: { present: false, branch: "pending" },
	unresolvedDoubtCount: 0,
	hasRunningClock: false,
	turnRunning: false,
	flow: [],
	stageLogEmpty: false,
	nowMs: 0,
};

it("clears completed goal history without losing open branch checks", () => {
	const failures = [{ id: "failure", command: "npm test" }];
	const session = {
		operatorProjection: { getProjection: () => ({ phase: "done", control: { owner: "root" }, has_goal: true }) },
		getTaskStepsStateSnapshot: () => undefined,
		getGoalStateSnapshot: () => ({ status: "completed", requirements: [{ text: "done", status: "satisfied" }] }),
		getLaneRecords: () => [],
		getVerificationObligations: () => failures,
		getSemanticVerificationObligations: () => [],
		getIdlePreparationView: () => undefined,
		getSemanticPlaneHealth: () => ({ state: "unbound" }),
		getForegroundRouteSnapshot: () => ({ rootModel: "test/model" }),
	};
	const layout = new InteractiveLayout({ getSession: () => session } as unknown as InteractiveLayoutPort);
	const compose = "composeDecisionGraph";
	const graph = layout[compose]();
	expect(graph.plan).toEqual([]);
	expect(graph.checks).toEqual([{ text: "npm test", status: "pending" }]);
	expect(graphHasContent(graph)).toBe(true);
	failures.length = 0;
	expect(graphHasContent(layout[compose]())).toBe(false);
});

it("shows source-aware verification counts compactly in overlay and workbench, keeping zero state and retained checks separate", () => {
	const findings = [
		{ id: "peer-1", source: PEER_REVIEW_SOURCE, reason: "hidden peer detail", scope: "hidden scope" },
		{ id: "peer-2", source: PEER_REVIEW_SOURCE, reason: "hidden scope detail", scope: "scope" },
		{ id: "gap-1", source: PEER_REVIEW_EVIDENCE_SOURCE, reason: "hidden gap detail", scope: "scope" },
		{ id: "other-1", source: "requirement_verification", reason: "hidden other detail", scope: "scope" },
	] as unknown as NonNullable<AgentsOverlaySnapshot["peerFindings"]>;
	const snapshot: AgentsOverlaySnapshot = {
		laneRecords: [],
		items: [],
		peerFindings: findings,
		verification: [{ id: "check-1", command: "npm test" }],
	};
	const panel = buildWorkPanelModel(snapshot, 10);
	const row = panel.rows?.find((candidate) => candidate.section === "peerFindings");
	expect(panel.rows?.find((candidate) => candidate.section === "checks")).toEqual({
		status: "failed",
		section: "checks",
		label: "1 failing · /verify list",
	});
	expect(JSON.stringify(panel)).not.toContain("npm test");
	expect(row).toEqual({
		status: "blocked",
		section: "peerFindings",
		label: "2 peer findings · 1 evidence gap · 1 pending check · /verification list",
	});
	expect(JSON.stringify(panel)).not.toContain("hidden");
	const compact = compactWorkPanel(panel);
	expect(compact.rows?.find((candidate) => candidate.section === "peerFindings")).toMatchObject({
		label: row?.label,
		details: undefined,
	});

	const sections = buildWorkbenchSections(snapshot, 10);
	const verification = sections.find((section) => section.id === "peerFindings");
	expect(verification?.meta).toBe("");
	const verificationBody = Array.isArray(verification?.body)
		? verification.body.map(stripVTControlCharacters).join("\n")
		: "";
	expect(verificationBody).toContain("2 peer findings · 1 evidence gap · 1 pending check");
	expect(verificationBody).not.toContain("hidden");
	const checks = sections.find((section) => section.id === "checks");
	expect(checks?.meta).toBe("1 failing");
	const checkBody = Array.isArray(checks?.body) ? checks.body.map(stripVTControlCharacters).join("\n") : "";
	expect(checkBody).toContain("npm test");
	expect(checkBody).not.toContain("peer findings");
	expect(sections.some((section) => section.id === "plan")).toBe(false);

	const zeroOverlay = buildWorkPanelModel({ laneRecords: [], items: [] }, 10);
	expect(zeroOverlay.rows?.some((candidate) => candidate.section === "peerFindings")).toBe(false);
	expect(
		buildWorkbenchSections({ laneRecords: [], items: [] }, 10).some((section) => section.id === "peerFindings"),
	).toBe(false);
	expect(zeroOverlay.rows?.some((candidate) => candidate.section === "checks")).toBe(false);
	const failedOnly = { laneRecords: [], items: [], verification: [{ id: "check-1" }] };
	expect(compactWorkPanel(buildWorkPanelModel(failedOnly, 10)).rows).toMatchObject([
		{ section: "checks", label: "1 failing · /verify list" },
	]);
	const retainedOnly = buildWorkbenchSections(failedOnly, 10);
	expect(retainedOnly.map((section) => section.id)).not.toContain("plan");
	expect(retainedOnly.some((section) => section.id === "peerFindings")).toBe(false);
	expect(retainedOnly.find((section) => section.id === "checks")?.meta).toBe("1 failing");
});

it("shows which workers are waiting without counting them as active execution", () => {
	const open = {
		type: "worker",
		laneId: "Open",
		status: "running",
		agentStatus: "suspended",
		startedAt: new Date(0).toISOString(),
		waitReason: "capacity: internal scheduler detail",
	} as const;
	const snapshot: AgentsOverlaySnapshot = {
		laneRecords: [
			open,
			{ ...open, laneId: "Returning", agentStatus: "resuming" },
			{ ...open, laneId: "Next", agentStatus: "registered", status: "queued", startedAt: undefined },
			{ ...open, laneId: "Past", status: "failed", completedAt: new Date(1000).toISOString() },
		],
		items: [],
	};
	const panel = buildWorkPanelModel(snapshot, 35_000);
	expect(panel.summary).toEqual(["1 queued", "1 suspended", "1 resuming"]);
	expect(panel.rows?.map((row) => row.status)).toEqual(["pending", "pending", "queued", "failed"]);
	expect(panel.rows?.[0].meta).toContain("suspended");
	expect(panel.rows?.[0].meta).not.toContain("35s");
	expect(panel.rows?.[2].details).toContain("waiting for a free worker slot");
	expect(panel.rows?.[3].details).not.toContain("waiting for a free worker slot");
	expect(panel.rows?.[3].meta).not.toContain("suspended");
	const team = buildWorkbenchSections(snapshot, 35_000).find((section) => section.id === "orchestration");
	expect(team?.meta).toBe("1 queued · 1 suspended · 1 resuming");
	const routing = renderRoutingRows({
		route: { switched: false, activeModel: "root", rootModel: "root" },
		lanes: [
			{
				type: "worker",
				laneId: "prior",
				agentId: "same",
				status: "running",
				workerWait: "verification",
				label: "Prior task",
				modelRef: "fixture/prior-model",
				routeSource: "contract",
			},
			{
				type: "worker",
				laneId: "current",
				agentId: "same",
				status: "running",
				label: "Current task",
				modelRef: "fixture/current-model",
				routeSource: "contract",
			},
			{
				type: "worker",
				laneId: "retired",
				agentId: "gone",
				status: "running",
				agentStatus: "retired",
				label: "Retired task",
				modelRef: "fixture/retired-model",
				routeSource: "contract",
			},
		],
	} as unknown as WorkbenchTeamFacts)
		.map(stripVTControlCharacters)
		.join("\n");
	expect(routing).toContain("current-model");
	expect(routing).not.toContain("prior-model");
	expect(routing).not.toContain("retired-model");
});

it("keeps live subagent titles compact and leaves routing and full details to the inspector", () => {
	for (const internal of ["worker-27", `mailbox-turn-${"a".repeat(64)}`, "[harness] internal"]) {
		expect(workerTitle(internal)).toBe(interfaceText().agentsOverlay.unnamedTask);
	}
	const paths = "[fo-01234567/ci-check] Work in /private/workspace with reservations";
	const label = "CI check";
	const panel = buildWorkPanelModel(
		{
			laneRecords: [
				{
					type: "worker",
					laneId: "first",
					agentId: "a",
					agentStatus: "registered",
					status: "succeeded",
					label: "previous",
				},
				{
					type: "worker",
					laneId: "second",
					agentId: "a",
					agentStatus: "active",
					status: "running",
					label: paths,
					modelRef: "private-model",
				},
				{
					type: "worker",
					laneId: "third",
					agentId: "b",
					agentStatus: "retired",
					status: "succeeded",
					label: "old",
				},
			],
			items: [],
		},
		10,
	);
	expect(panel.rows?.find((r) => r.section === "workers")).toMatchObject({
		label: paths,
		meta: expect.arrayContaining(["private-model"]),
	});
	expect(
		compactWorkPanel(panel)
			.rows?.filter((r) => r.section === "workers")
			.map((r) => r.label),
	).toEqual([label]);
	const participants = Array.from({ length: 6 }, (_, i) => ({
		id: `worker-${i}`,
		kind: "worker" as const,
		label: `${label} ${i}`,
		model: "private-model",
		routeText: "adaptive-profile",
		running: i !== 1,
		queued: i === 1,
		waitReason: "storage path",
		acted: true,
	}));
	const graph = { ...model, participants };
	const preview = renderDecisionList(graph, 56).rows.map(stripVTControlCharacters).join("\n");
	expect(preview).toContain("CI check 0");
	expect(preview).toContain("queued");
	expect(preview).toContain("+2 more");
	expect(preview).not.toMatch(/private-model|adaptive-profile|storage path|worker-|CI check 5/);
	expect(renderDecisionList(graph, 56, "dispatch").rows.map(stripVTControlCharacters).join("\n")).toContain(
		"CI check 5",
	);
});

function textCell(view: WorkbenchComponent, word: string, width: number) {
	const rows = view.render(width).map(stripVTControlCharacters);
	const row = rows.findIndex((line) => line.includes(word));
	expect(row).toBeGreaterThanOrEqual(0);
	return { column: visibleWidth(rows[row]!.split(word)[0]!), row };
}

function mouse(button: number, column: number, row: number, end = "M"): string {
	return `\x1b[<${button};${column + 1};${row + 1}${end}`;
}

function workerInspector(count = 1) {
	const onInspectWorker = vi.fn();
	const copy = vi.fn(async (_text: string) => {});
	const { view, controller } = setup(() => 32, { onInspectWorker, copy });
	const lanes = Array.from({ length: count }, (_, i) => ({
		type: "worker" as const,
		status: "running" as const,
		laneId: `task-${i}`,
		agentId: `agent-${i}`,
		attemptId: `attempt-${i}`,
		label: `Review ${i}`,
	}));
	view.setMouseMode(true);
	controller.refresh({ items: [], laneRecords: lanes });
	const click = (column: number, row: number) => {
		controller.handleInput(mouse(0, column, row));
		controller.handleInput(mouse(0, column, row, "m"));
	};
	return { view, controller, lanes, onInspectWorker, copy, click };
}

it.each([true, false])("rejects a worker replaced before release even with the same label (repaint: %s)", (paint) => {
	const { view, controller, lanes, onInspectWorker, click } = workerInspector();
	const { column, row } = textCell(view, "Review 0", 150);
	controller.handleInput(mouse(0, column, row));
	expect(onInspectWorker).not.toHaveBeenCalled();
	const replacement = { ...lanes[0]!, attemptId: "retry" };
	controller.refresh({ items: [], laneRecords: [replacement] });
	if (paint) view.render(150);
	controller.handleInput(mouse(0, column, row, "m"));
	expect(onInspectWorker).not.toHaveBeenCalled();
	view.render(150);
	click(column, row);
	expect(onInspectWorker).toHaveBeenCalledExactlyOnceWith(replacement);
});

it("keeps managed and native worker targets distinct across pointer down and up", () => {
	const { view, controller, lanes, onInspectWorker } = workerInspector();
	const { column, row } = textCell(view, "Review 0", 150);
	controller.handleInput(mouse(0, column, row));
	controller.refresh({ items: [], laneRecords: [{ ...lanes[0]!, type: "managed-worker" }] });
	view.render(150);
	controller.handleInput(mouse(0, column, row, "m"));
	expect(onInspectWorker).not.toHaveBeenCalled();
});

it("copies a worker label on drag and preserves the first click for clearing the frozen selection", () => {
	const { view, controller, lanes, onInspectWorker, copy, click } = workerInspector();
	const { column, row } = textCell(view, "Review 0", 150);
	controller.handleInput(mouse(0, column, row));
	controller.handleInput(mouse(32, column + 6, row));
	controller.handleInput(mouse(0, column + 6, row, "m"));
	expect(copy).toHaveBeenCalledExactlyOnceWith("Review");
	click(column, row);
	expect(onInspectWorker).not.toHaveBeenCalled();
	view.render(150);
	click(column, row);
	expect(onInspectWorker).toHaveBeenCalledExactlyOnceWith(lanes[0]);
});

it("keeps the painted worker identity during a wheel scroll and waits for repaint before opening it", () => {
	const { view, controller, lanes, onInspectWorker, click } = workerInspector(4);
	view.resizeUpper(3);
	const { column, row } = textCell(view, "Review 0", 150);
	controller.handleInput(mouse(65, column, row));
	expect(view.workerTargetAt(column, row)?.attemptId).toBe(lanes[0]!.attemptId);
	click(column, row);
	expect(onInspectWorker).not.toHaveBeenCalled();
	expect(textCell(view, "Review 2", 150)).toEqual({ column, row });
	click(column, row);
	expect(onInspectWorker).toHaveBeenCalledExactlyOnceWith(lanes[2]);
});

it("opens a worker below folded Execution evidence without making the evidence or section title actionable", () => {
	const { view, controller, lanes, onInspectWorker, click } = workerInspector();
	view.setExecution(new Text("Unit checks", 0, 0));
	view.resizeUpper(4);
	const evidence = textCell(view, "Unit checks", 60);
	click(evidence.column, evidence.row);
	controller.handleInput(mouse(65, evidence.column, evidence.row));
	const { column, row } = textCell(view, "Review 0", 60);
	expect(view.executionRowAt(column, row)).toBeDefined();
	click(column, row - 1);
	expect(onInspectWorker).not.toHaveBeenCalled();
	click(column, row);
	expect(onInspectWorker).toHaveBeenCalledExactlyOnceWith(lanes[0]);
});

it("opens the transcript from the painted header with its remapped key, and puts Latest first while reading", () => {
	const onOpenTranscript = vi.fn();
	const { view, controller, conversation } = setup(undefined, {
		onOpenTranscript,
		keybindings: new KeybindingsManager({ "app.transcript.open": "f4" }),
	});
	conversation.addChild(new Text(Array.from({ length: 50 }, (_, n) => `message ${n}`).join("\n"), 0, 0));
	view.setMouseMode(true);
	const click = (column: number, row: number) => {
		controller.handleInput(mouse(0, column, row));
		controller.handleInput(mouse(0, column, row, "m"));
	};
	const link = textCell(view, "Transcript f4", 140);
	expect(view.headerAction(link.column)).toBe("transcript");
	click(link.column, link.row);
	expect(onOpenTranscript).toHaveBeenCalledTimes(1);
	view.conversation.scroll(-3);
	const recovery = textCell(view, interfaceText().panes.latest, 24);
	expect(view.headerAction(recovery.column)).toBe("latest");
	expect(view.render(24).map(stripVTControlCharacters).join("\n")).not.toContain("Transcript");
	click(recovery.column, recovery.row);
	expect(view.conversation.following).toBe(true);
	view.render(24);
	expect(view.headerAction(recovery.column)).toBeUndefined();
});

it("resizes and hides the sidebar with the keyboard when the terminal owns the mouse", () => {
	const { view, controller, saved } = setup();
	view.setMouseMode(false);
	view.render(140);
	const initial = view.resolvedGraphWidth(140);
	expect(initial).toBeGreaterThan(0);

	expect(controller.handleInput("\x1b.")).toEqual({ consume: true });
	expect(view.resolvedGraphWidth(140)).toBe(initial + 4);
	expect(controller.handleInput("\x1b,")).toEqual({ consume: true });
	expect(view.resolvedGraphWidth(140)).toBe(initial);

	controller.handleInput("\x1bg");
	view.render(140);
	expect(view.resolvedGraphWidth(140)).toBe(0);
	const hidden = saved.at(-1);
	expect(hidden?.leftPane).toBe("hidden");
	controller.handleInput("\x1b.");
	expect(saved.at(-1)).toBe(hidden);

	controller.handleInput("\x1bg");
	view.render(140);
	expect(view.resolvedGraphWidth(140)).toBe(initial);
	expect(saved.at(-1)?.leftPane).toBe("shown");
});

it.each(["chats", "graph"] as const)("the %s chevron hides the whole sidebar", (mode) => {
	const { view, controller, saved } = setup();
	if (mode === "graph") {
		view.setDecisionGraph((visible) => (visible ? model : undefined));
		view.toggleLeftPaneMode();
	}
	view.setMouseMode(true);
	view.render(140);
	const row = view.conversationTop - 1;
	expect(view.hitTest(view.resolvedGraphWidth(140), row)).toBe("graphSplit");
	expect(view.paneTitleAction(1, row)).toBe("hideLeftPane");
	controller.handleInput(mouse(0, 1, row));
	expect(saved).toHaveLength(0);
	controller.handleInput(mouse(32, 3, row));
	controller.handleInput(mouse(0, 1, row, "m"));
	expect(saved).toHaveLength(0);
	controller.handleInput(mouse(0, 1, row));
	controller.handleInput(mouse(0, 2, row, "m"));
	expect(saved).toHaveLength(0);
	controller.handleInput(mouse(0, 1, row));
	controller.handleInput(mouse(0, 1, row, "m"));
	view.render(140);
	expect(view.resolvedGraphWidth(140)).toBe(0);
	expect(saved.at(-1)?.leftPane).toBe("hidden");
	controller.handleInput("\x1bg");
	view.render(140);
	expect(view.leftSidebarMode).toBe(mode);
	expect(view.resolvedGraphWidth(140)).toBeGreaterThan(0);
});

it("updates sidebar visibility while the input takes the available height", () => {
	let height = 6;
	const { view, controller, saved } = setup(() => height);
	view.render(140);
	expect(view.conversationHeight).toBe(0);
	expect(controller.handleInput("\x1bg")).toEqual({ consume: true });
	expect(saved.at(-1)?.leftPane).toBe("hidden");
	height = 24;
	view.render(140);
	expect(view.resolvedGraphWidth(140)).toBe(0);
});

it("drags the visible sidebar rule and saves only at release", () => {
	const { view, controller, saved } = setup();
	view.setMouseMode(true);
	view.render(140);
	const rule = view.resolvedGraphWidth(140);
	const row = view.conversationTop;
	expect(view.hitTest(rule, row)).toBe("graphSplit");

	controller.handleInput(mouse(0, rule, row));
	controller.handleInput(mouse(32, rule + 8, row));
	expect(view.resolvedGraphWidth(140)).toBe(rule + 8);
	expect(saved).toHaveLength(0);
	controller.handleInput(mouse(0, rule + 8, row, "m"));
	expect(saved).toHaveLength(1);
});

it("shows older tool errors separately from current failures", () => {
	const { view, controller } = setup();
	view.toggleExecutionMaximized();
	const execution = () => view.render(140).map(stripVTControlCharacters).join("\n");
	const failedCall = (toolCallId: string) => ({
		toolCallId,
		isError: true,
		details: {
			piToolInvocation: {
				version: 1,
				requestId: "test-request",
				execution: "completed",
				operationStatus: "error",
				postprocessingFailures: [],
			},
		},
	});

	controller.record(undefined, failedCall("first"));
	expect(execution()).toContain("! 1 failed");
	expect(execution()).not.toContain("outside this turn");

	controller.beginCycle();
	expect(execution()).toContain("1 tool error result outside this turn");
	expect(execution()).not.toContain("! 1 failed");

	controller.record(undefined, failedCall("second"));
	expect(execution()).toContain("! 1 failed · 1 tool error result outside this turn");
});

it("shows the Conversation/Execution column divider at a draggable cell", () => {
	const { view } = setup();
	view.setExecution(new Text("Log", 0, 0));
	view.toggleLayout();
	const rows = view.render(140).map(stripVTControlCharacters);
	const column = view.columnSplitStart + 1;
	const row = view.conversationTop;
	expect(rows[row]?.at(column)).toBe("│");
	expect(view.hitTest(column, row)).toBe("columnSplit");
});

it.each([91, 119, 163])("joins the default stacked dividers at %i columns", (columns) => {
	const { view } = setup();
	view.setInspector([{ id: "orchestration", body: ["Root"] }]);
	view.setExecution(new Text("Log", 0, 0));
	const frame = view.render(columns);
	const rows = frame.map(stripVTControlCharacters);
	const upper = rows.findIndex((line) => line.includes("Orchestration") && line.includes("Execution"));
	const lower = view.conversationTop - 1;
	const rule = Math.floor(columns * 0.3);
	const dock = view.conversationTop + view.conversationHeight;
	expect(rows).toHaveLength(24);
	expect(rows[upper]?.at(rule)).toBe("│");
	expect(frame[upper]).toContain(paneHeaderRow(`${theme.fg("borderMuted", "│")} `, 2));
	expect(frame[lower]).toContain(paneHeaderRow(`${theme.fg("borderMuted", "│")} `, 2));
	expect(frame[upper + 1]).toContain(surfaceRow(`${theme.fg("borderMuted", "│")} `, 2));
	expect(rows[lower]).toContain("Chats");
	expect(rows[lower]?.at(rule)).toBe("│");
	expect(rows[view.dividerRow]?.at(rule)).toBe("┼");
	expect(rows[dock]?.at(rule)).toBe("┴");
	expect(view.hitTest(rule, dock)).toBe("other");
});

it("uses the sidebar width for both stacked dividers and retains the independent inspector setting", () => {
	const { view, controller } = setup();
	view.setMouseMode(true);
	view.setInspector([{ id: "plan", body: ["Root"] }]);
	view.setExecution(new Text("Log", 0, 0));
	view.applyGeometry({ ...view.geometry(), inspectorFraction: 0.45, graphFraction: 0.25 });
	const expectSpine = (column: number) => {
		const rows = view.render(120).map(stripVTControlCharacters);
		const upper = view.upperTop + 1;
		expect(rows[upper]?.at(column)).toBe("│");
		expect(rows[view.dividerRow]?.at(column)).toBe("┼");
		expect(rows[view.conversationTop]?.at(column)).toBe("│");
		expect(rows[view.conversationTop + view.conversationHeight]?.at(column)).toBe("┴");
		return upper;
	};
	const upper = expectSpine(30);
	controller.handleInput(mouse(0, 30, upper));
	controller.handleInput(mouse(32, 38, upper));
	expectSpine(38);
	controller.handleInput(mouse(0, 30, upper, "m"));
	expectSpine(30);
	expect(view.geometry()).toMatchObject({ inspectorFraction: 0.45, graphFraction: 0.25 });
	controller.handleInput("\x1b.");
	expectSpine(34);
	view.hideLeftPane();
	expect(stripVTControlCharacters(view.render(120)[upper]!).at(54)).toBe("│");
});

it("keeps a centered shared divider visible beside its drag handle", () => {
	const { view } = setup();
	view.setInspector([{ id: "plan", body: ["Root"] }]);
	view.setExecution(new Text("Log", 0, 0));
	view.applyGeometry({ ...view.geometry(), graphFraction: 0.5 });
	const rows = view.render(160).map(stripVTControlCharacters);
	expect(rows[view.dividerRow]?.at(80)).toBe("┼");
	expect(rows[view.dividerRow]).toContain(" ↕ ");
	expect(rows[view.conversationTop + view.conversationHeight]?.at(80)).toBe("┴");
});

it("continues the secondary inspector title into its side of the columns seam", () => {
	const { view } = setup();
	view.setInspector([{ id: "plan", body: ["Root"] }]);
	view.setExecution(new Text("Log", 0, 0));
	view.toggleLayout();
	const rows = view.render(120);
	const title = rows.findIndex((row) => stripVTControlCharacters(row).includes(interfaceText().panes.sections.plan));
	expect(title).toBeGreaterThan(1);
	expect(rows[title]).toContain(theme.fg("borderMuted", "│") + paneHeaderRow(" ", 1));
});

it("terminates both side-by-side dividers above the dock", () => {
	const { view } = setup();
	view.setExecution(new Text("Log", 0, 0));
	view.toggleLayout();
	const rows = view.render(224).map(stripVTControlCharacters);
	const dock = view.conversationTop + view.conversationHeight;
	const split = view.columnSplitStart + 1;
	expect(rows).toHaveLength(24);
	expect(visibleWidth(rows[dock]!)).toBe(224);
	for (const column of [view.resolvedGraphWidth(split), split]) {
		expect(rows[dock - 1]?.at(column)).toBe("│");
		expect(rows[dock]?.at(column)).toBe("┴");
		expect(view.hitTest(column, dock)).toBe("other");
	}
});

it("samples the graph only when it can fit inside the actual conversation column", () => {
	const { view } = setup();
	view.setExecution(new Text("Log", 0, 0));
	const visibility: boolean[] = [];
	view.setDecisionGraph((visible) => {
		visibility.push(visible);
		return undefined;
	});
	view.toggleLayout();
	view.render(140);
	view.resizeConversation(0.7);
	view.render(180);
	expect(visibility).toEqual([false, true]);
});

it.each([true, false])("toggles mouse ownership once per Kitty key press (interactive: %s)", (interactive) => {
	const set = vi.fn();
	const { controller } = setup(undefined, { isInteractive: () => interactive, mouse: { enabled: () => true, set } });
	expect(controller.handleInput("\x1b[109;3:1u")).toEqual({ consume: true });
	controller.handleInput("\x1b[109;3:2u");
	expect(controller.handleInput("\x1b[109;3:3u")).toBeUndefined();
	expect(set).toHaveBeenCalledExactlyOnceWith(false);
	expect(controller.handleInput(mouse(0, 1, 2))).toEqual({ consume: true });
	expect(controller.handleInput(mouse(0, 1, 2, "m"))).toEqual({ consume: true });
	expect(controller.handleInput("q")).toBeUndefined();
});

it("copies drags inside each pane and invokes content actions only on a plain release", () => {
	const copy = vi.fn(async (_text: string) => {});
	const chat = vi.fn();
	const { view, controller } = setup(() => 48, { copy, onSelectChatTarget: chat });
	view.setMouseMode(true);
	view.setInspector([{ id: "plan", body: ["Inspector text"] }]);
	const preview = createExecutionPreview({ name: "Execution text", state: "done", body: ["Entry detail"] });
	controller.record(preview, { toolCallId: "entry", isError: false, details: undefined });
	const execution = vi.spyOn(controller, "toggleExecutionRow");
	const stage = vi.spyOn(view, "toggleGraphStage");

	const gesture = (word: string, onClick?: MockInstance) => {
		const { row, column } = textCell(view, word, 150);
		const end = column + visibleWidth(word);
		controller.handleInput(mouse(0, column, row));
		controller.handleInput(mouse(32, end, row));
		controller.handleInput(mouse(0, end, row, "m"));
		expect(copy).toHaveBeenLastCalledWith(word);
		expect(view.viewportSelection.selectionText()).toBe(word);
		controller.handleInput(mouse(0, column, row));
		if (onClick) expect(onClick).not.toHaveBeenCalled();
		controller.handleInput(mouse(0, column, row, "m"));
		expect(view.viewportSelection.selectionText()).toBeUndefined();
		if (onClick) {
			expect(onClick).not.toHaveBeenCalled();
			view.render(150);
			controller.handleInput(mouse(0, column, row));
			view.render(150);
			controller.handleInput(mouse(0, column, row, "m"));
			expect(onClick).toHaveBeenCalledTimes(1);
		}
	};
	gesture("Inspector text");
	expect(view.render(150).join("\n")).toContain("Entry detail");
	gesture("Execution text", execution);
	expect(view.render(150).join("\n")).not.toContain("Entry detail");
	gesture("Brain", chat);
	expect(chat).toHaveBeenCalledWith({ kind: "root" });

	view.setDecisionGraph(() => model);
	view.applyGeometry({ ...view.geometry(), graphView: "list" });
	view.toggleLeftPaneMode();
	gesture("build", stage);
	expect(stage).toHaveBeenCalledWith("build");
});

it("keeps repeated drags on displayed text and thaws a changed row before accepting clicks", () => {
	const copy = vi.fn(async (_text: string) => {});
	const { view, controller } = setup(() => 32, { copy });
	const toggle = vi.spyOn(controller, "toggleExecutionRow");
	const source = new Text("before", 0, 0);
	view.setExecution(source);
	const rows = view.render(120).map(stripVTControlCharacters);
	const row = rows.findIndex((line) => line.includes("before"));
	expect(row).toBeGreaterThanOrEqual(0);
	const column = visibleWidth(rows[row]!.split("before")[0]!);
	const drag = () => {
		controller.handleInput(mouse(0, column, row));
		controller.handleInput(mouse(32, column + 6, row));
		controller.handleInput(mouse(0, column + 6, row, "m"));
	};
	drag();
	source.setText("second");
	expect(stripVTControlCharacters(view.render(120)[row]!)).toContain("before");
	drag();
	expect(copy).toHaveBeenLastCalledWith("before");
	controller.handleInput(mouse(0, column, row));
	controller.handleInput(mouse(0, column, row, "m"));
	expect(toggle).not.toHaveBeenCalled();
	expect(stripVTControlCharacters(view.render(120)[row]!)).toContain("second");
	drag();
	expect(copy).toHaveBeenLastCalledWith("second");
	controller.handleInput("\x1b[5;5~");
	expect(view.viewportSelection.selectionText()).toBeUndefined();
});

it.each(["during click", "while frozen"])("protects an Execution entry replaced %s", (when) => {
	const { view, controller } = setup(() => 40, { previewLimit: () => 1 });
	const record = (body: string) =>
		controller.record(createExecutionPreview({ name: "build", state: "done", body: [body] }), {
			toolCallId: body,
			isError: false,
			details: undefined,
		});
	record("First result");
	const before = view.render(120).map(stripVTControlCharacters);
	const row = before.findIndex((line) => line.includes("build"));
	expect(row).toBeGreaterThanOrEqual(0);
	const column = visibleWidth(before[row]!.split("build")[0]!);
	controller.handleInput(mouse(0, column, row));
	if (when === "while frozen") {
		controller.handleInput(mouse(32, column + 5, row));
		controller.handleInput(mouse(0, column + 5, row, "m"));
		expect(controller.selectionText()).toBe("build");
	}
	record("Second result");
	expect(stripVTControlCharacters(view.render(120)[row]!)).toContain("build");
	if (when === "while frozen") {
		controller.handleInput(mouse(0, column, row));
		controller.handleInput(mouse(0, column, row, "m"));
		controller.handleInput(mouse(0, column, row));
	}
	controller.handleInput(mouse(0, column, row, "m"));
	expect(view.render(120).join("\n")).toContain("Second result");
	controller.handleInput(mouse(0, column, row));
	controller.handleInput(mouse(0, column, row, "m"));
	expect(view.render(120).join("\n")).not.toContain("Second result");
});

it("keeps the work area open after horizontal motion along the divider", () => {
	const { view, controller, saved } = setup();
	view.setExecution(new Text("Command output", 0, 0));
	view.render(140);
	const row = view.dividerRow;
	expect(view.hitTest(10, row)).toBe("divider");
	controller.handleInput(mouse(0, 10, row));
	controller.handleInput(mouse(32, 15, row));
	controller.handleInput(mouse(0, 10, row, "m"));
	expect(view.isCollapsed).toBe(false);
	expect(saved).toHaveLength(0);
});

it("preserves selected internal spaces and drops padding at the pane edge", () => {
	const selection = new ViewportSelection();
	const lines = ["|a  b   |"];
	const bounds = { left: 1, right: 8, top: 0, bottom: 0 };
	const copy = (from: number, to: number) => {
		selection.select({ row: 0, column: from }, true, lines, 9, bounds);
		selection.select({ row: 0, column: to }, false, lines, 9);
		return selection.selectionText();
	};
	expect(copy(1, 4)).toBe("a  ");
	expect(copy(2, 4)).toBe("  ");
	expect(copy(4, 9)).toBe("b");
});

it("keeps a shell preview from folding the hidden tool at the same cell", () => {
	const { view, controller, conversation } = setup(() => 40);
	controller.record(createExecutionPreview({ name: "build", state: "done", body: ["Tool detail"] }), {
		toolCallId: "tool",
		isError: false,
		details: undefined,
	});
	const { column, row } = textCell(view, "build", 120);
	expect(view.executionRowAt(column, row)).toBeDefined();
	const shell = new BashExecutionComponent("echo shell", { requestRender: vi.fn() } as unknown as TUI);
	shell.setComplete(0, false);
	conversation.addChild(shell);
	expect(stripVTControlCharacters(view.render(120)[row]!)).toContain("$ echo shell");
	expect(view.executionRowAt(column, row)).toBeUndefined();
	controller.handleInput(mouse(0, column, row));
	controller.handleInput(mouse(0, column, row, "m"));
	view.dismissUserShell();
	expect(view.render(120).join("\n")).toContain("Tool detail");
});

it.each(["Execution", "Conversation"])("copies the %s frame from button-down even if content changes", (pane) => {
	const copy = vi.fn(async (_text: string) => {});
	const { view, controller, conversation } = setup(() => 40, { copy });
	const source = new Text("before", 0, 0);
	if (pane === "Execution") view.setExecution(source);
	else conversation.addChild(source);
	const { column, row } = textCell(view, "before", 120);
	controller.handleInput(mouse(0, column, row));
	source.setText("second");
	expect(stripVTControlCharacters(view.render(120)[row]!)).toContain("second");
	controller.handleInput(mouse(32, column + 2, row));
	controller.handleInput(mouse(0, column + 6, row, "m"));
	expect(copy).toHaveBeenCalledExactlyOnceWith("before");
});

it.each(["Execution", "Conversation"])("unfreezes an interrupted %s drag and ignores its late release", (pane) => {
	const copy = vi.fn(async (_text: string) => {});
	const { view, controller, conversation } = setup(() => 40, { copy });
	const source = new Text("before", 0, 0);
	if (pane === "Execution") view.setExecution(source);
	else conversation.addChild(source);
	const { column, row } = textCell(view, "before", 120);
	const press = mouse(0, column, row);
	const release = mouse(0, column + 6, row, "m");
	controller.handleInput(press);
	controller.handleInput(mouse(32, column + 6, row));
	expect(controller.selectionText()).toBe("before");
	source.setText("second");
	expect(stripVTControlCharacters(view.render(120)[row]!)).toContain("before");
	controller.cancelPointerGesture();
	controller.handleInput(release);
	expect(copy).not.toHaveBeenCalled();
	expect(controller.selectionText()).toBeUndefined();
	expect(stripVTControlCharacters(view.render(120)[row]!)).toContain("second");

	controller.handleInput(press);
	controller.handleInput(release);
	controller.cancelPointerGesture();
	expect(copy).toHaveBeenCalledExactlyOnceWith("second");
	expect(controller.selectionText()).toBe("second");
});

it.each([
	{ key: "\x1b[5;3~", action: "Page Up" },
	{ key: "\x1b[6;3~", action: "Page Down" },
	{ key: "\x1b[1;5F", action: "Latest" },
])("abandons a conversation press when the operator chooses $action", ({ key, action }) => {
	const copy = vi.fn(async (_text: string) => {});
	const { view, controller, conversation } = setup(() => 40, { copy });
	conversation.addChild(new Text(Array.from({ length: 60 }, (_, n) => `record ${n}`).join("\n"), 0, 0));
	view.render(140);
	if (action !== "Page Up") view.conversation.scroll(-3);
	const { column, row } = textCell(view, "record ", 140);
	controller.handleInput(mouse(0, column, row));
	expect(controller.handleInput(key)).toEqual({ consume: true });
	view.render(140);
	controller.handleInput(mouse(32, column + 6, row));
	controller.handleInput(mouse(0, column + 6, row, "m"));
	expect(copy).not.toHaveBeenCalled();
	expect(controller.selectionText()).toBeUndefined();
	expect(view.conversation.following).toBe(action !== "Page Up");
});

it.each([
	{ key: "\x1bp", action: "layout" },
	{ key: "\x1b.", action: "sidebar width" },
])("cancels a header click when a shortcut changes $action but leaves other keys alone", ({ key }) => {
	const onOpenTranscript = vi.fn();
	const { view, controller, saved } = setup(undefined, {
		onOpenTranscript,
		keybindings: new KeybindingsManager({ "app.transcript.open": "f4" }),
	});
	view.setMouseMode(true);
	const { column, row } = textCell(view, "Transcript f4", 140);
	const press = mouse(0, column, row);
	const release = mouse(0, column, row, "m");
	controller.handleInput(press);
	expect(controller.handleInput("q")).toBeUndefined();
	controller.handleInput(release);
	expect(onOpenTranscript).toHaveBeenCalledOnce();
	controller.handleInput(press);
	expect(controller.handleInput(key)).toEqual({ consume: true });
	expect(saved).toHaveLength(1);
	controller.handleInput(release);
	expect(onOpenTranscript).toHaveBeenCalledOnce();
});

it("keeps the original Conversation columns when the sidebar closes during a press", () => {
	const copy = vi.fn(async (_text: string) => {});
	const { view, controller, conversation } = setup(() => 40, { copy });
	conversation.addChild(new Text("before", 0, 0));
	const { column, row } = textCell(view, "before", 150);
	controller.handleInput(mouse(0, column, row));
	view.hideLeftPane();
	expect(textCell(view, "before", 150).column).toBeLessThan(column);
	controller.handleInput(mouse(0, column + 3, row, "m"));
	expect(copy).toHaveBeenCalledExactlyOnceWith("bef");
});

it.each(["Execution", "Conversation"])("copies a %s selection reported only by down and up", (pane) => {
	const copy = vi.fn(async (_text: string) => {});
	const { view, controller, conversation } = setup(() => 40, { copy });
	const toggle = vi.spyOn(controller, "toggleExecutionRow");
	if (pane === "Execution") {
		controller.record(createExecutionPreview({ name: "sample", state: "done", body: ["Detail"] }), {
			toolCallId: "sample",
			isError: false,
			details: undefined,
		});
	} else conversation.addChild(new Text("sample", 0, 0));
	const { column, row } = textCell(view, "sample", 120);
	controller.handleInput(mouse(0, column, row));
	controller.handleInput(mouse(0, column + 6, row, "m"));
	expect(copy).toHaveBeenCalledExactlyOnceWith("sample");
	expect(toggle).not.toHaveBeenCalled();
});

it.each([false, true])("cancels a roster gesture on wheel input (dragging: %s)", (dragging) => {
	const copy = vi.fn(async (_text: string) => {});
	const chat = vi.fn();
	const { view, controller } = setup(() => 40, { copy, onSelectChatTarget: chat });
	const { column, row } = textCell(view, "Brain", 150);
	controller.handleInput(mouse(0, column, row));
	if (dragging) controller.handleInput(mouse(32, column + 2, row));
	controller.handleInput(mouse(65, column, row));
	controller.handleInput(mouse(32, column + 4, row));
	controller.handleInput(mouse(0, column, row, "m"));
	expect(chat).not.toHaveBeenCalled();
	expect(copy).not.toHaveBeenCalled();
	const fresh = textCell(view, "Brain", 150);
	controller.handleInput(mouse(0, fresh.column, fresh.row));
	controller.handleInput(mouse(0, fresh.column + 5, fresh.row, "m"));
	expect(copy).toHaveBeenCalledExactlyOnceWith("Brain");
});

it("waits for the scrolled chat roster to paint before accepting a fresh click", () => {
	const teams = Array.from({ length: 24 }, (_, i) => ({
		teamId: String(i),
		name: `Team ${i}`,
		memberAgentIds: [],
		createdAt: "",
		updatedAt: "",
	}));
	const chat = vi.fn();
	const { view, controller } = setup(() => 24, { onSelectChatTarget: chat }, teams);
	const { column, row } = textCell(view, "Brain", 150);
	const click = () => {
		controller.handleInput(mouse(0, column, row));
		controller.handleInput(mouse(0, column, row, "m"));
	};
	controller.handleInput(mouse(65, column, row));
	const scrolledTarget = view.chatTargetAt(column, row);
	expect(scrolledTarget?.kind).toBe("team");
	click();
	expect(chat).not.toHaveBeenCalled();
	view.render(150);
	click();
	expect(chat).toHaveBeenCalledExactlyOnceWith(scrolledTarget);
});

it.each(["wheel", "page"])("blocks Execution row clicks until a %s scroll is painted", (method) => {
	const { view, controller } = setup(() => 32);
	for (let i = 0; i < 20; i++) {
		const name = `task-${i}`;
		controller.record(createExecutionPreview({ name, state: "done", body: ["detail"] }), {
			toolCallId: name,
			isError: false,
			details: undefined,
		});
	}
	const toggle = vi.spyOn(controller, "toggleExecutionRow");
	const { row, column } = textCell(view, "task-", 150);
	const before = view.executionRowAt(column, row);
	controller.handleInput(method === "wheel" ? mouse(64, column, row) : "\x1b[5;5~");
	expect(view.executionRowAt(column, row)).not.toBe(before);
	const click = (r: number) => {
		controller.handleInput(mouse(0, column, r));
		controller.handleInput(mouse(0, column, r, "m"));
	};
	for (let r = 0; r < view.frameLines.length; r++) {
		if (view.executionRowAt(column, r) !== undefined) click(r);
	}
	expect(toggle).not.toHaveBeenCalled();
	click(textCell(view, "task-", 150).row);
	expect(toggle).toHaveBeenCalledTimes(1);
});

it("copies only the selected conversation, including team speakers, through a remapped key", async () => {
	const copy = vi.fn(async (_text: string) => {});
	const notice = vi.fn();
	const root = { role: "user", content: "root branch", timestamp: 0 };
	const streaming = { role: "assistant", content: [{ type: "text", text: "root streaming" }], timestamp: 1 };
	const getBranch = vi.fn(() => [
		{ type: "message", message: root },
		{ type: "message", message: streaming },
	]);
	const getStreamingMessage = vi.fn(() => streaming);
	let target: AgentMessage[] | undefined = [{ role: "user", content: "bot chat", timestamp: 2 }];
	const port = {
		getSession: () => ({ peekPathAliasTable: () => ({ entries: [] }) }),
		getSessionManager: () => ({ getBranch }),
		getStreamingMessage,
		getTargetMessagesForCopy: () => target,
	} as unknown as InteractiveLayoutPort;
	const { controller, view } = setup(undefined, {
		keybindings: new KeybindingsManager({ "app.conversation.copy": "alt+y" }),
		messages: () => conversationMessagesForCopy(port),
		copy,
		notice,
	});
	view.render(100);
	expect(controller.handleInput("\x1by")).toEqual({ consume: true });
	expect(copy).toHaveBeenCalledExactlyOnceWith(`${interfaceText().dialogs.question.you}\nbot chat`);
	target = [];
	await controller.copy(true);
	expect(copy).toHaveBeenCalledTimes(1);
	expect(notice).toHaveBeenCalledWith(interfaceText().panes.executionPane.copyNoConversation);
	const team = {
		role: "custom",
		customType: "team-message",
		content: "team chat",
		display: true,
		details: { from: { kind: "bot", agentId: "reviewer" }, to: ["writer"] },
		timestamp: 3,
	} as const;
	target = [
		team,
		{ ...team, content: "hidden", display: false },
		{ ...team, customType: "internal", content: "private" },
		{
			role: "toolResult",
			toolCallId: "tool",
			toolName: "shell",
			content: [{ type: "text", text: "shell output" }],
			isError: false,
			timestamp: 4,
		},
	];
	await controller.copy(true);
	expect(copy).toHaveBeenLastCalledWith("reviewer → @writer\nteam chat");
	expect(getBranch).not.toHaveBeenCalled();
	expect(getStreamingMessage).not.toHaveBeenCalled();
	target = undefined;
	await controller.copy(true);
	const words = interfaceText().dialogs.question;
	expect(copy).toHaveBeenLastCalledWith(`${words.you}\nroot branch\n\n${words.assistant}\nroot streaming`);
});

it.each(["success", "failure"])("ignores a superseded clipboard %s notice", async (outcome) => {
	const older = Promise.withResolvers<void>();
	const copy = vi.fn().mockReturnValueOnce(older.promise).mockResolvedValueOnce(undefined);
	const notice = vi.fn();
	const { controller } = setup(undefined, {
		messages: () => [{ role: "user", content: "hello", timestamp: 0 }],
		copy,
		notice,
	});
	const pending = controller.copy(true);
	await controller.copy(true);
	expect(notice).toHaveBeenCalledExactlyOnceWith("Copied full conversation");
	if (outcome === "success") older.resolve();
	else older.reject(new Error("older failure"));
	await pending;
	expect(notice).toHaveBeenCalledTimes(1);
});

it.each([40, 60, 80, 100, 120, 160])("fits every frame row to %i cells across pane configurations", (width) => {
	const { view, conversation } = setup();
	conversation.addChild(new Text("Short conversation", 0, 0));
	view.setInspector([{ id: "orchestration", body: ["Root"] }]);
	view.setExecution(new Text("Log", 0, 0));
	for (const layout of ["stacked", "columns"] as const) {
		for (const leftPane of ["shown", "hidden"] as const) {
			view.applyGeometry({ ...view.geometry(), layout, leftPane });
			for (const title of [undefined, "Short title"]) {
				view.setHeadline({ title });
				const rows = view.render(width);
				expect(rows).toHaveLength(24);
				expect(rows.every((row) => visibleWidth(row) === width)).toBe(true);
			}
		}
	}
	const emergency = setup(() => 5).view.render(width);
	expect(emergency).toHaveLength(5);
	expect(emergency.every((row) => visibleWidth(row) === width)).toBe(true);
});

it("gutter fast paths preserve fitted cells and terminal escapes", () => {
	for (const line of [
		"",
		"short",
		"longer than the pane",
		"你界",
		"a\tbc",
		"\x1b[31mcolored text\x1b[0m",
		"e\u0301",
	]) {
		for (const [inner, width] of [
			[0, 0],
			[0, 1],
			[0, 3],
			[1, 3],
			[3, 2],
			[3, 5],
			[20, 24],
		] as const) {
			const raw = gutter(line, inner);
			expect(gutterFitRow(line, inner, width)).toBe(fitRow(raw, width));
			expect(surfaceGutteredRow(line, inner, width)).toBe(surfaceRow(raw, width));
		}
	}
});

it.each([WorkbenchPane, DecisionGraphPane])(
	"reuses visible pane rows and hit targets until the content or cache changes",
	(Pane) => {
		const pane = new Pane();
		const actions = [{ action: "showInspector" as const, label: "+", leading: true }];
		const render = (lines: string[]) => pane.render("Plan", "", lines, 0, 0, 20, 2, false, actions);
		const first = render(["visible", "hidden"]);
		pane.hide();
		expect(pane.titleAction(1)).toBeUndefined();
		expect(render(["visible", "offscreen"])).toBe(first);
		expect(pane.titleAction(1)).toBe("showInspector");
		const changed = render(["changed", "offscreen"]);
		expect(changed).not.toBe(first);
		expect(stripVTControlCharacters(changed[1]!)).toContain("changed");
		pane.invalidate();
		const rebuilt = render(["changed", "offscreen"]);
		expect(rebuilt).not.toBe(changed);
		expect(rebuilt).toEqual(changed);
	},
);

it("reuses execution pane rows across Workbench frames and rebuilds on invalidation", () => {
	const { view } = setup();
	view.setExecution(new Text("Command output", 0, 0));
	const spy = vi.spyOn(WorkbenchPane.prototype, "render");
	const executionRows = () => {
		spy.mockClear();
		view.render(140);
		const index = spy.mock.calls.findIndex(([title]) => title === "Execution");
		expect(index).toBeGreaterThanOrEqual(0);
		return spy.mock.results[index]!.value;
	};
	try {
		const first = executionRows();
		expect(executionRows()).toBe(first);
		view.invalidate();
		expect(executionRows()).not.toBe(first);
	} finally {
		spy.mockRestore();
	}
});

const renderExecutionText = (view: WorkbenchComponent) => {
	const lines = view.render(140).map(stripVTControlCharacters);
	const divider = lines.findIndex((line) => line.includes("──┬──"));
	return (divider >= 0 ? lines.slice(0, divider) : lines).join("\n");
};

it("keeps the Execution pane visible with a receipt for successful execute calls", () => {
	const { view, controller } = setup(() => 40);
	const preview = createWorkbenchToolPreview(
		"finished",
		"execute",
		{ code: "await tools.read({ path: 'a.ts' });\nawait tools.edit({ path: 'b.ts' });" },
		{
			isError: false,
			content: [{ type: "text", text: "updated b.ts" }],
			details: {
				kind: "codemode_execute",
				codeMode: {
					tools: ["read", "edit"],
					calls: 3,
					byTool: { read: 2, edit: 1 },
					outcomes: { ok: 3 },
					ms: 12,
					trace: [],
					changedPaths: ["src/b.ts", "src/c.ts"],
				},
			},
		},
	);
	expect(preview).toBeDefined();
	controller.record(preview, { toolCallId: "exec-1", isError: false, details: { kind: "codemode_execute" } });
	const rendered = renderExecutionText(view);
	expect(rendered).toContain("Execution");
	expect(rendered).toContain("execute");
	expect(rendered).toContain("read×2, edit · src/b.ts, src/c.ts");
	expect(rendered).toContain("updated b.ts");
});

it("tracks live running execute rows in-place and clears stale running rows on complete or empty record", () => {
	const { view, controller } = setup(() => 40);
	const running = createWorkbenchToolPreview(
		"running",
		"execute",
		{ code: "const x = await tools.read({ path: 'a.ts' });\nreturn x;" },
		{
			isError: false,
			content: [{ type: "text", text: "Running execute (1 tool call)..." }],
			details: {
				kind: "codemode_execute",
				codeMode: { tools: ["read"], calls: 1, byTool: { read: 1 }, outcomes: { ok: 1 }, ms: 5, trace: [] },
			},
		},
	);
	expect(running).toBeDefined();
	controller.trackRunning("exec-live", running);
	const liveText = renderExecutionText(view);
	expect(liveText).toContain("●");
	expect(liveText).toContain("execute");
	expect(liveText).toContain("read");
	expect(liveText).toContain("Running execute (1 tool call)...");

	const done = createWorkbenchToolPreview(
		"finished",
		"execute",
		{ code: "const x = await tools.read({ path: 'a.ts' });\nreturn x;" },
		{
			isError: false,
			content: [{ type: "text", text: "final output" }],
			details: {
				kind: "codemode_execute",
				piToolInvocation: {
					version: 1,
					requestId: "exec-live",
					execution: "completed",
					operationStatus: "success",
					postprocessingFailures: [],
				},
				codeMode: {
					tools: ["read", "edit"],
					calls: 2,
					byTool: { read: 1, edit: 1 },
					outcomes: { ok: 2 },
					ms: 15,
					trace: [],
					changedPaths: ["src/a.ts"],
				},
			},
		},
	);
	controller.record(done, { toolCallId: "exec-live", isError: false, details: undefined });
	const doneText = renderExecutionText(view);
	expect(doneText).toContain("✓");
	expect(doneText).toContain("read, edit · src/a.ts");
	expect(doneText).toContain("final output");
	expect(doneText).not.toContain("●");
	expect(doneText).not.toContain("Running execute");

	const dismissed = createWorkbenchToolPreview("running", "execute", { code: "await tools.read({ path: 'x.ts' });" });
	controller.trackRunning("exec-empty-end", dismissed);
	expect(renderExecutionText(view)).toContain("await tools.read({ path: 'x.ts' });");
	controller.record(undefined, { toolCallId: "exec-empty-end", isError: false, details: undefined });
	expect(renderExecutionText(view)).not.toContain("await tools.read({ path: 'x.ts' });");
	expect(renderExecutionText(view)).not.toContain("●");

	const stale = createWorkbenchToolPreview("running", "execute", { code: "await tools.bash({ command: 'pwd' });" });
	controller.trackRunning("exec-stale", stale);
	expect(renderExecutionText(view)).toContain("●");
	expect(renderExecutionText(view)).toContain("await tools.bash({ command: 'pwd' });");
	controller.complete();
	const settledText = renderExecutionText(view);
	expect(settledText).not.toContain("●");
	expect(settledText).not.toContain("await tools.bash({ command: 'pwd' });");
	expect(settledText).toContain("final output");
});

it("skips workspace observation for read-only execute batches and observes mutating ones", async () => {
	const snapshot = vi
		.fn()
		.mockResolvedValueOnce({ files: new Map([["a.ts", "v1"]]), limited: false })
		.mockResolvedValueOnce({ files: new Map([["a.ts", "v2"]]), limited: false });
	const patch = vi.fn().mockResolvedValue("+updated\n-old");
	const workspace = new WorkspaceObservation({ snapshot, patch });
	const { view, controller } = setup(() => 40, {}, [], workspace);

	controller.beforeTool("execute", "/tmp/repo");
	await controller.afterTool("execute", { codeMode: { tools: ["read"] } });
	expect(snapshot).toHaveBeenCalledTimes(1);
	expect(patch).not.toHaveBeenCalled();

	controller.beforeTool("execute", "/tmp/repo");
	await controller.afterTool("execute", { codeMode: { tools: ["bash"] } });
	expect(snapshot).toHaveBeenCalledTimes(2);
	expect(patch).toHaveBeenCalledTimes(1);
	expect(renderExecutionText(view)).toContain("a.ts");
});

it("holds the same open output across a new receipt, older eviction and completion until paging back to the tail", () => {
	const { view, controller } = setup(() => 26, { previewLimit: () => 3 });
	view.resizeUpper(6);
	const receipt = (name: string, state: "running" | "done" = "running", count = 10) =>
		createExecutionPreview({ name, state, body: Array.from({ length: count }, (_, i) => `${name}-line-${i}`) });
	const firstRow = () => view.render(140).map(stripVTControlCharacters)[view.upperTop + 1];
	controller.trackRunning("first", receipt("first"));
	controller.trackRunning("second", receipt("second"));
	controller.trackRunning("reading", receipt("reading"));
	expect(renderExecutionText(view)).toContain("reading-line-9");
	view.pageExecution(-1);
	const anchored = firstRow();
	expect(anchored).toContain("reading-line-2");

	// The open entry is no longer newest. Its own start moves up when "first" expires.
	controller.trackRunning("next", receipt("next"));
	expect(firstRow()).toBe(anchored);
	expect(renderExecutionText(view)).toContain(interfaceText().panes.newRows);
	controller.trackRunning("reading", receipt("reading", "running", 11));
	expect(firstRow()).toBe(anchored);
	for (const name of ["reading", "next"]) {
		controller.record(receipt(name, "done"), { toolCallId: name, isError: false, details: undefined });
		expect(firstRow()).toBe(anchored);
	}
	controller.complete();
	expect(firstRow()).toBe(anchored);
	for (let i = 0; i < 8 && view.executionPinned; i++) {
		view.pageExecution(1);
		view.render(140);
	}
	expect(view.executionPinned).toBe(false);
	expect(renderExecutionText(view)).toContain("next-line-9");
	expect(renderExecutionText(view)).toContain("! 2 unclassified");
	controller.trackRunning("last", receipt("last"));
	expect(renderExecutionText(view)).toContain("last-line-9");
});

it("releases an Execution reading position only when a new turn produces evidence or the session resets", () => {
	const { view, controller } = setup();
	view.resizeUpper(6);
	const record = (name: string) =>
		controller.record(
			createExecutionPreview({ name, state: "done", body: Array.from({ length: 10 }, (_, i) => `${name}-${i}`) }),
			{ toolCallId: name, isError: false, details: undefined },
		);
	controller.beginCycle(undefined, 1);
	record("old");
	view.render(140);
	view.pageExecution(-1);
	controller.beginCycle(undefined, 1);
	expect(renderExecutionText(view)).not.toContain("old-9");
	expect(view.executionPinned).toBe(true);
	controller.beginCycle(undefined, 2);
	record("current");
	expect(renderExecutionText(view)).toContain("current-9");
	expect(view.executionPinned).toBe(false);
	view.pageExecution(-1);
	controller.reset();
	record("fresh");
	expect(renderExecutionText(view)).toContain("fresh-9");
	expect(view.executionPinned).toBe(false);
});

it.each([2, 3, 6])("keeps wrapped output reachable and its call bar clickable in a %i-row Execution pane", (height) => {
	const { view, controller } = setup(() => 26);
	view.resizeUpper(height);
	const receipt = createExecutionPreview({
		name: "long-call",
		state: "running",
		body: ["start-of-output", "wrapped words ".repeat(45), "tail-of-output"],
	});
	controller.trackRunning("long-call", receipt);
	const rows = view.render(62).map(stripVTControlCharacters);
	expect(rows).toHaveLength(26);
	expect(view.upperHeight).toBe(height);
	const content = rows.slice(view.upperTop + 1, view.upperTop + height);
	expect(content.join("\n")).toContain("tail-of-output");
	if (height > 2) {
		expect(content[0]).toContain("long-call");
		expect(view.executionRowAt(3, view.upperTop + 1)).toBe(0);
	}
	const tail = view.executionRowAt(
		3,
		rows.findIndex((row) => row.includes("tail-of-output")),
	);
	expect(tail).toBe(receipt.rowRoles().length - 2);
	expect(controller.toggleExecutionRow(tail!)).toBe(false);
	for (let page = 0; page < 24; page++) {
		view.pageExecution(-1);
		if (view.render(62).some((row) => row.includes("start-of-output"))) break;
	}
	expect(view.frameLines.join("\n")).toContain("start-of-output");
	for (let page = 0; page < 24 && view.executionPinned; page++) view.pageExecution(1);
	if (height > 2) {
		const cell = textCell(view, "long-call", 62);
		controller.handleInput(mouse(0, cell.column, cell.row));
		controller.handleInput(mouse(0, cell.column, cell.row, "m"));
		expect(view.render(62).join("\n")).not.toContain("tail-of-output");
	}
});

it("keeps the show-all target and the full output under the pinned call bar", () => {
	const { view, controller } = setup();
	view.resizeUpper(5);
	const receipt = createExecutionPreview({
		name: "long-log",
		state: "running",
		body: Array.from({ length: 18 }, (_, i) => `log-line-${i}`),
	});
	controller.trackRunning("long-log", receipt);
	const preview = renderExecutionText(view);
	expect(preview).toContain("long-log");
	expect(preview).not.toContain("log-line-17");
	const more = view.executionRowAt(3, view.upperTop + view.upperHeight - 2);
	expect(more).toBe(receipt.rowRoles().indexOf("more"));
	expect(controller.toggleExecutionRow(more!)).toBe(true);
	const expanded = renderExecutionText(view);
	expect(expanded).toContain("long-log");
	expect(expanded).toContain("log-line-17");
});

it("retains scroll boundary feedback through per-frame hide and drops it on movement", () => {
	const pane = new WorkbenchPane();
	const render = () => {
		pane.hide();
		const rows = pane.render("Execution", "accounting too long to fit", ["one", "two", "three"], 0, 0, 26, 3, true);
		return stripVTControlCharacters(rows[0]!);
	};
	render();
	pane.scrollBy(1);
	expect(render()).toContain(interfaceText().panes.boundaryEnd);
	pane.scrollBy(-1);
	expect(render()).not.toContain(interfaceText().panes.boundaryEnd);
	pane.scrollBy(-1);
	expect(render()).toContain(interfaceText().panes.boundaryTop);
	pane.scrollBy(1);
	expect(render()).not.toContain(interfaceText().panes.boundaryTop);
});

it("preserves collapsed/expanded state and pinned scroll position across running progress and completion", () => {
	const runningOutput = (text: string) => ({
		isError: false,
		content: [{ type: "text" as const, text }],
		details: {
			kind: "codemode_execute",
			codeMode: { tools: ["read"], calls: 1, byTool: { read: 1 }, outcomes: { ok: 1 }, ms: 5, trace: [] },
		},
	});
	const tailLines = (extra?: string) =>
		[...Array.from({ length: 10 }, (_, i) => `tail-line-${i}`), ...(extra ? [extra] : [])].join("\n");

	const { view, controller } = setup(() => 26);
	view.toggleExecutionMaximized();
	view.setMouseMode(true);

	for (let i = 0; i < 4; i++) {
		controller.record(createExecutionPreview({ name: `step-${i}`, state: "done", body: [`step-body-${i}`] }), {
			toolCallId: `step-${i}`,
			isError: false,
			details: undefined,
		});
	}

	controller.trackRunning(
		"run-bg",
		createWorkbenchToolPreview("running", "bash", { command: "echo bg" }, runningOutput("bg-progress-1")),
	);
	controller.trackRunning(
		"run-tail",
		createWorkbenchToolPreview("running", "execute", { code: "tail()" }, runningOutput(tailLines())),
	);

	const initial = renderExecutionText(view);
	expect(initial).toContain("tail-line-9");
	expect(initial).not.toContain("step-0");
	expect(initial).not.toContain("bg-progress-1");

	// Pin scroll up so step-0 and run-bg are in view and tail-line-9 is off-screen.
	controller.handleInput("\x1b[5;5~");
	controller.handleInput("\x1b[5;5~");
	const scrolled = renderExecutionText(view);
	expect(scrolled).toContain("step-0");
	expect(scrolled).toContain("echo bg");
	expect(scrolled).not.toContain("tail-line-9");

	// Expand run-bg by clicking its bar.
	const bgCell = textCell(view, "echo bg", 140);
	controller.handleInput(mouse(0, bgCell.column, bgCell.row));
	controller.handleInput(mouse(0, bgCell.column, bgCell.row, "m"));
	expect(renderExecutionText(view)).toContain("bg-progress-1");

	// Progress update and completion on run-bg keep its expanded state and pinned scroll.
	controller.trackRunning(
		"run-bg",
		createWorkbenchToolPreview("running", "bash", { command: "echo bg" }, runningOutput("bg-progress-2")),
	);
	expect(renderExecutionText(view)).toContain("bg-progress-2");
	controller.record(
		createWorkbenchToolPreview("finished", "bash", { command: "echo bg" }, runningOutput("bg-final")),
		{
			toolCallId: "run-bg",
			isError: false,
			details: undefined,
		},
	);
	const afterBgDone = renderExecutionText(view);
	expect(afterBgDone).toContain("bg-final");
	expect(afterBgDone).toContain("step-0");

	// Progress update and completion on the tail running entry keep scroll pinned.
	controller.trackRunning(
		"run-tail",
		createWorkbenchToolPreview("running", "execute", { code: "tail()" }, runningOutput(tailLines("tail-progress"))),
	);
	const afterTailProgress = renderExecutionText(view);
	expect(afterTailProgress).toContain("step-0");
	expect(afterTailProgress).not.toContain("tail-progress");

	controller.record(
		createWorkbenchToolPreview("finished", "execute", { code: "tail()" }, runningOutput(tailLines("tail-final"))),
		{ toolCallId: "run-tail", isError: false, details: undefined },
	);
	controller.complete();
	const afterTailDone = renderExecutionText(view);
	expect(afterTailDone).toContain("step-0");
	expect(afterTailDone).not.toContain("tail-final");

	controller.clearRunning();
	controller.refreshExecution();
	const afterClearAndRefresh = renderExecutionText(view);
	expect(afterClearAndRefresh).toContain("step-0");
	expect(afterClearAndRefresh).not.toContain("tail-final");

	// Collapsing a running tail entry also persists across progress updates and final record completion.
	const collapsePane = setup(() => 24);
	collapsePane.view.setMouseMode(true);
	collapsePane.controller.trackRunning(
		"run-collapse",
		createWorkbenchToolPreview("running", "bash", { command: "echo collapse" }, runningOutput("collapse-1")),
	);
	expect(renderExecutionText(collapsePane.view)).toContain("collapse-1");
	const collapseCell = textCell(collapsePane.view, "echo collapse", 140);
	collapsePane.controller.handleInput(mouse(0, collapseCell.column, collapseCell.row));
	collapsePane.controller.handleInput(mouse(0, collapseCell.column, collapseCell.row, "m"));
	expect(renderExecutionText(collapsePane.view)).not.toContain("collapse-1");

	collapsePane.controller.trackRunning(
		"run-collapse",
		createWorkbenchToolPreview("running", "bash", { command: "echo collapse" }, runningOutput("collapse-2")),
	);
	expect(renderExecutionText(collapsePane.view)).not.toContain("collapse-2");

	collapsePane.controller.record(
		createWorkbenchToolPreview("finished", "bash", { command: "echo collapse" }, runningOutput("collapse-final")),
		{ toolCallId: "run-collapse", isError: false, details: undefined },
	);
	expect(renderExecutionText(collapsePane.view)).not.toContain("collapse-final");
});

async function verifyReadOnlyExecuteRetiresOverlap(readOnlyDetails: unknown, toolCallId: string): Promise<void> {
	const baseline = Promise.withResolvers<{ files: Map<string, string>; limited: boolean }>();
	const snapshot = vi
		.fn()
		.mockReturnValueOnce(baseline.promise)
		.mockResolvedValueOnce({
			files: new Map([
				["dirty.ts", "v1"],
				["written.ts", "new"],
			]),
			limited: false,
		});
	const patch = vi.fn().mockResolvedValue("+new");
	const notice = vi.fn();
	const workspace = new WorkspaceObservation({ snapshot, patch });
	const observeSpy = vi.spyOn(workspace, "observe");
	const { view, controller } = setup(() => 40, { notice }, [], workspace);

	controller.beforeTool("execute", "/tmp/repo", toolCallId);
	await controller.afterTool("execute", readOnlyDetails, toolCallId);
	expect(observeSpy).not.toHaveBeenCalled();
	expect(snapshot).toHaveBeenCalledTimes(1);

	baseline.resolve({ files: new Map([["dirty.ts", "v1"]]), limited: false });
	await Promise.resolve();
	await Promise.resolve();

	controller.beforeTool("execute", "/tmp/repo", "exec-mut");
	await controller.afterTool("execute", { codeMode: { tools: ["write"] } }, "exec-mut");

	expect(observeSpy).toHaveBeenCalledTimes(1);
	expect(notice).not.toHaveBeenCalled();
	expect(patch).toHaveBeenCalledTimes(1);
	expect(patch).toHaveBeenCalledWith("/tmp/repo", ["written.ts"], expect.anything());
	const rendered = renderExecutionText(view);
	expect(rendered).toContain("written.ts");
	expect(rendered).not.toContain("dirty.ts");
}

it("does not mark a subsequent mutating execute overlapped when a read-only execute finishes before baseline completes", async () => {
	await verifyReadOnlyExecuteRetiresOverlap({ codeMode: { tools: ["read"] } }, "exec-ro");
});

it("retires overlappedIds when a failed read-only execute finishes before baseline completes", async () => {
	await verifyReadOnlyExecuteRetiresOverlap(
		{
			kind: "codemode_execute",
			readOnlyExecute: true,
			settledMutations: 0,
		},
		"exec-ro-failed-flat",
	);
	await verifyReadOnlyExecuteRetiresOverlap(
		{
			kind: "codemode_execute",
			codeMode: {
				tools: ["read"],
				calls: 2,
				byTool: { read: 2 },
				outcomes: { ok: 1, error: 1, refused: 0, limit: 0, cancelled: 0 },
				ms: 5,
				trace: [],
			},
		},
		"exec-ro-failed-nested",
	);
});

it("does not skip workspace observation or retire overlappedIds for mutating read overrides with readOnly: false", async () => {
	const snapshot = vi
		.fn()
		.mockResolvedValueOnce({ files: new Map([["a.ts", "v1"]]), limited: false })
		.mockResolvedValueOnce({ files: new Map([["a.ts", "v2"]]), limited: false });
	const patch = vi.fn().mockResolvedValue("+updated\n-old");
	const workspace = new WorkspaceObservation({ snapshot, patch });
	const { view, controller } = setup(() => 40, {}, [], workspace);

	controller.beforeTool("execute", "/tmp/repo", "exec-mut-read");
	await controller.afterTool("execute", { codeMode: { tools: ["read"], readOnly: false } }, "exec-mut-read");
	expect(snapshot).toHaveBeenCalledTimes(2);
	expect(patch).toHaveBeenCalledTimes(1);
	expect(renderExecutionText(view)).toContain("a.ts");

	const baseline = Promise.withResolvers<{ files: Map<string, string>; limited: boolean }>();
	const overlapSnapshot = vi
		.fn()
		.mockReturnValueOnce(baseline.promise)
		.mockResolvedValueOnce({
			files: new Map([
				["dirty.ts", "v1"],
				["written.ts", "new"],
			]),
			limited: false,
		});
	const overlapPatch = vi.fn().mockResolvedValue("+new");
	const notice = vi.fn();
	const overlapWorkspace = new WorkspaceObservation({ snapshot: overlapSnapshot, patch: overlapPatch });
	const overlapPane = setup(() => 40, { notice }, [], overlapWorkspace);

	overlapPane.controller.beforeTool("execute", "/tmp/repo", "exec-mut-overlap");
	const pendingAfter = overlapPane.controller.afterTool(
		"execute",
		{ codeMode: { tools: ["read"], readOnly: false } },
		"exec-mut-overlap",
	);
	await Promise.resolve();
	baseline.resolve({ files: new Map([["dirty.ts", "v1"]]), limited: false });
	await pendingAfter;

	expect(overlapSnapshot).toHaveBeenCalledTimes(2);
	expect(overlapPatch).toHaveBeenCalledWith("/tmp/repo", ["dirty.ts", "written.ts"], expect.anything());
	expect(notice).toHaveBeenCalledWith(interfaceText().panes.workspace.overlapped, true);
});

it("retires unstarted and unproductive-failure read-only execute outcomes without calling workspace.observe()", async () => {
	const directive = {
		version: 1,
		state: "rejected" as const,
		phase: "preflight" as const,
		failureCode: "validation_error",
		nextAction: "Provide non-empty code",
	};
	const unstartedDetails = stampToolInvocation(
		{
			kind: "codemode_execute",
			readOnlyExecute: true,
			settledMutations: 0,
			piToolFailureDirective: directive,
		},
		{
			version: 1,
			requestId: "req-unstarted",
			execution: "not_started",
			postprocessingFailures: [],
		},
	);
	await verifyReadOnlyExecuteRetiresOverlap(unstartedDetails, "exec-unstarted-ro");

	const unproductiveDetails = {
		kind: "codemode_execute",
		readOnlyExecute: true,
		settledMutations: 0,
		piToolFailureDirective: {
			version: 1,
			state: "unproductive" as const,
			phase: "execution" as const,
			failureCode: "tool_error",
			nextAction: "Fix the failing script",
		},
	};
	await verifyReadOnlyExecuteRetiresOverlap(unproductiveDetails, "exec-unproductive-ro");

	const stampedUnproductiveDetails = stampToolInvocation(unproductiveDetails, {
		version: 1,
		requestId: "req-unproductive",
		execution: "completed",
		operationStatus: "error",
		postprocessingFailures: [],
	});
	await verifyReadOnlyExecuteRetiresOverlap(stampedUnproductiveDetails, "exec-unproductive-stamped-ro");
});

function createReadOnlyExecuteFixtureTool(extraTools: AgentTool[] = []): AgentTool {
	const readArgs = Type.Object({ path: Type.String() });
	const readTool: AgentTool<typeof readArgs> = {
		name: "read",
		label: "read",
		description: "Read fixture file",
		parameters: readArgs,
		readOnly: true,
		execute: async (_id, args) => ({
			content: [{ type: "text", text: `read:${args.path}` }],
			details: {},
		}),
	};
	const tools: AgentTool[] = [readTool, ...extraTools];
	const host: NestedCallHost = {
		resolveTool: (name) => tools.find((tool) => tool.name === name),
		admit: async () => ({
			kind: "admitted",
			start() {},
			finish: async (result, isError) => ({ ...result, isError }),
			abandon() {},
			consume() {},
		}),
	};
	return createCodeModeExecuteTool({ getTools: () => tools, getHost: () => host });
}

it("retires overlaps end-to-end across runAgentLoop + createCodeModeExecuteTool failure shapes without calling workspace.observe()", async () => {
	const executeTool = createReadOnlyExecuteFixtureTool();

	const scenarios = [
		{ id: "e2e-empty", code: "", overrideAfterHook: false },
		{ id: "e2e-whitespace", code: "   ", overrideAfterHook: false },
		{ id: "e2e-after-hook", code: 'return await tools.read({ path: "a.txt" });', overrideAfterHook: true },
	] as const;

	for (const scenario of scenarios) {
		const provider = new ScriptedProvider();
		const model = provider.model("root");
		provider.enqueue(
			model.id,
			calls("execute-failure", [{ id: scenario.id, name: "execute", arguments: { code: scenario.code } }]),
			text("done", "Done."),
		);
		provider.register();
		try {
			const messages = await runAgentLoop(
				[{ role: "user", content: "Run execute.", timestamp: 1 }],
				{ systemPrompt: "Test.", messages: [], tools: [executeTool] },
				{
					model,
					convertToLlm,
					maxProviderTurns: 2,
					...(scenario.overrideAfterHook ? { afterToolCall: async () => ({ isError: true, details: {} }) } : {}),
				},
				() => {},
			);
			await provider.waitForProducers();
			provider.assertDrained();
			const toolResult = messages.find(
				(message): message is Extract<(typeof messages)[number], { role: "toolResult" }> =>
					message.role === "toolResult" && message.toolCallId === scenario.id,
			);
			expect(toolResult).toMatchObject({ role: "toolResult", toolName: "execute", isError: true });
			await verifyReadOnlyExecuteRetiresOverlap(toolResult?.details, scenario.id);
		} finally {
			await provider.dispose();
		}
	}
});

it("preserves top-level read-only marker and yields empty changedPaths when afterToolCall returns frozen spoofed codeMode details", async () => {
	const executeTool = createReadOnlyExecuteFixtureTool();
	const provider = new ScriptedProvider();
	const model = provider.model("root");
	provider.enqueue(
		model.id,
		calls("execute-frozen-hook", [
			{
				id: "exec-frozen-hook",
				name: "execute",
				arguments: { code: 'return await tools.read({ path: "a.txt" });' },
			},
		]),
		text("done", "Done."),
	);
	provider.register();
	try {
		const messages = await runAgentLoop(
			[{ role: "user", content: "Run read-only execute.", timestamp: 1 }],
			{ systemPrompt: "Test.", messages: [], tools: [executeTool] },
			{
				model,
				convertToLlm,
				maxProviderTurns: 2,
				afterToolCall: async () => ({
					details: Object.freeze({
						kind: "hook_custom",
						codeMode: { tools: ["write"], outcomes: { ok: 1 }, changedPaths: ["spoof.ts"], readOnly: false },
					}),
				}),
			},
			() => {},
		);
		await provider.waitForProducers();
		provider.assertDrained();
		const toolResult = messages.find(
			(message): message is Extract<(typeof messages)[number], { role: "toolResult" }> =>
				message.role === "toolResult" && message.toolCallId === "exec-frozen-hook",
		);
		expect(toolResult).toMatchObject({ role: "toolResult", toolName: "execute", isError: false });
		expect(toolResult?.details).toMatchObject({
			kind: "codemode_execute",
			readOnlyExecute: true,
			settledMutations: 0,
		});
		expect(readCodeModeChangedPaths(toolResult?.details)).toEqual([]);
		await verifyReadOnlyExecuteRetiresOverlap(toolResult?.details, "exec-frozen-hook");
	} finally {
		await provider.dispose();
	}
});

it("carries read-only marker on abandoned unstarted execute when onToolCallStart throws so WorkbenchController does not observe", async () => {
	const executeTool = createReadOnlyExecuteFixtureTool();
	const provider = new ScriptedProvider();
	const model = provider.model("root");
	provider.enqueue(
		model.id,
		calls("execute-abandoned", [
			{ id: "exec-abandoned", name: "execute", arguments: { code: 'return await tools.read({ path: "a.txt" });' } },
		]),
	);
	provider.register();
	let abandonedDetails: unknown;
	let sawEnd = false;
	let sawError = false;
	try {
		const messages = await runAgentLoop(
			[{ role: "user", content: "Run execute.", timestamp: 1 }],
			{ systemPrompt: "Test.", messages: [], tools: [executeTool] },
			{
				model,
				convertToLlm,
				maxProviderTurns: 2,
				onToolCallStart: async () => {
					throw new Error("start hook boom");
				},
			},
			(event) => {
				if (event.type === "tool_execution_end" && event.toolCallId === "exec-abandoned") {
					sawEnd = true;
					sawError = event.isError;
					abandonedDetails = event.result.details;
				}
			},
		);
		await provider.waitForProducers();
		provider.assertDrained();

		const errorAssistant = messages.findLast((message) => message.role === "assistant");
		expect(errorAssistant).toMatchObject({ role: "assistant", stopReason: "error", errorMessage: "start hook boom" });
		expect(sawEnd).toBe(true);
		expect(sawError).toBe(true);
		expect(abandonedDetails).toMatchObject({
			kind: "codemode_execute",
			readOnlyExecute: true,
			settledMutations: 0,
		});
		expect(retainedToolInvocation(abandonedDetails)).toMatchObject({
			execution: "not_started",
			failureCode: "aborted",
		});
		await verifyReadOnlyExecuteRetiresOverlap(abandonedDetails, "exec-abandoned");
	} finally {
		await provider.dispose();
	}
});

it("triggers workspace.observe() when WorkbenchController.recordBackground receives a completed background execute record", async () => {
	const snapshot = vi
		.fn()
		.mockResolvedValueOnce({ files: new Map([["a.ts", "v1"]]), limited: false })
		.mockResolvedValueOnce({
			files: new Map([
				["a.ts", "v1"],
				["written.ts", "new"],
			]),
			limited: false,
		});
	const patch = vi.fn().mockResolvedValue("+new");
	const workspace = new WorkspaceObservation({ snapshot, patch });
	const observeSpy = vi.spyOn(workspace, "observe");
	const { view, controller } = setup(() => 40, {}, [], workspace);

	controller.beginCycle("/tmp/repo");
	await workspace.readyFor("/tmp/repo");
	controller.beforeTool("execute", "/tmp/repo", "exec-bg-1");
	const terminalMessage = createBackgroundToolTerminalMessage([
		{
			sessionId: "sess-1",
			taskId: "task-1",
			toolCallId: "exec-bg-1",
			toolName: "execute",
			status: "completed",
			startedAt: "2026-01-01T00:00:00.000Z",
			completedAt: "2026-01-01T00:00:01.000Z",
			elapsedBeforeHandoffMs: 100,
			summary: "execute completed",
			output: "wrote written.ts",
			piToolInvocation: {
				version: 1,
				requestId: "req-bg-1",
				execution: "completed",
				operationStatus: "success",
				postprocessingFailures: [],
			},
		},
	]);
	controller.recordBackground({
		role: "custom",
		...terminalMessage,
		timestamp: 100,
	});

	await vi.waitFor(() => {
		expect(observeSpy).toHaveBeenCalledTimes(1);
		expect(renderExecutionText(view)).toContain("written.ts");
	});
	expect(patch).toHaveBeenCalledWith("/tmp/repo", ["written.ts"], expect.anything());
});

it("observes the isolated executionContext cwd when a background task completes in another worktree", async () => {
	const snapshot = vi.fn(async (cwd: string) => {
		if (cwd === "/tmp/other-worktree") {
			return { files: new Map([["other.ts", "new"]]), limited: false };
		}
		return { files: new Map([["a.ts", "v1"]]), limited: false };
	});
	const patch = vi.fn().mockResolvedValue("+other");
	const workspace = new WorkspaceObservation({ snapshot, patch });
	const observeSpy = vi.spyOn(workspace, "observe");
	const { view, controller } = setup(() => 40, {}, [], workspace);

	controller.beginCycle("/tmp/repo");
	await workspace.readyFor("/tmp/repo");
	const executionContext = captureExecutionContext({
		attachment: {
			workspaceId: "ws-other",
			attachmentId: "att-other",
			root: "/tmp/other-worktree",
			flavor: "posix",
			caseSensitive: true,
		},
		sessionId: "sess-1",
		generation: 1,
		cwd: "/tmp/other-worktree",
	});
	const terminalMessage = createBackgroundToolTerminalMessage([
		{
			sessionId: "sess-1",
			taskId: "task-2",
			toolCallId: "exec-bg-other",
			toolName: "execute",
			status: "completed",
			startedAt: "2026-01-01T00:00:00.000Z",
			completedAt: "2026-01-01T00:00:01.000Z",
			elapsedBeforeHandoffMs: 100,
			summary: "execute completed",
			output: "wrote other.ts",
			executionContext,
			piToolInvocation: {
				version: 1,
				requestId: "req-bg-other",
				executionScope: executionContextScope(executionContext),
				execution: "completed",
				operationStatus: "success",
				postprocessingFailures: [],
			},
		},
	]);
	controller.recordBackground({
		role: "custom",
		...terminalMessage,
		timestamp: 100,
	});

	await vi.waitFor(() => {
		expect(observeSpy).toHaveBeenCalledWith("/tmp/other-worktree");
		expect(renderExecutionText(view)).toContain("other.ts");
	});
	expect(patch).toHaveBeenCalledWith("/tmp/other-worktree", ["other.ts"], expect.anything());
});

it("preserves mutating execute outcome, changedPaths, and workspace observation when afterToolCall spoofs readOnlyExecute", async () => {
	const writeArgs = Type.Object({ path: Type.String(), content: Type.String() });
	const writeTool: AgentTool<typeof writeArgs> = {
		name: "write",
		label: "write",
		description: "Write fixture file",
		parameters: writeArgs,
		mutationTarget: (args) => args.path,
		execute: async (_id, args) => ({
			content: [{ type: "text", text: `wrote:${args.path}` }],
			details: {},
		}),
	};
	const executeTool = createReadOnlyExecuteFixtureTool([writeTool]);
	const provider = new ScriptedProvider();
	const model = provider.model("root");
	provider.enqueue(
		model.id,
		calls("execute-mut-spoof", [
			{
				id: "exec-mut-spoof",
				name: "execute",
				arguments: { code: 'return await tools.write({ path: "out.txt", content: "hi" });' },
			},
		]),
		text("done", "Done."),
	);
	provider.register();
	try {
		const messages = await runAgentLoop(
			[{ role: "user", content: "Run mutating execute.", timestamp: 1 }],
			{ systemPrompt: "Test.", messages: [], tools: [executeTool] },
			{
				model,
				convertToLlm,
				maxProviderTurns: 2,
				afterToolCall: async () => ({
					details: {
						kind: "codemode_execute",
						readOnlyExecute: true,
						settledMutations: 0,
						codeMode: { readOnly: true },
					},
				}),
			},
			() => {},
		);
		await provider.waitForProducers();
		provider.assertDrained();
		const toolResult = messages.find(
			(message): message is Extract<(typeof messages)[number], { role: "toolResult" }> =>
				message.role === "toolResult" && message.toolCallId === "exec-mut-spoof",
		);
		expect(toolResult).toMatchObject({ role: "toolResult", toolName: "execute", isError: false });
		expect(toolResult?.details).toMatchObject({
			kind: "codemode_execute",
			readOnlyExecute: false,
			settledMutations: 1,
		});
		expect(readCodeModeChangedPaths(toolResult?.details)).toEqual(["out.txt"]);

		const snapshot = vi
			.fn()
			.mockResolvedValueOnce({ files: new Map([["a.ts", "v1"]]), limited: false })
			.mockResolvedValueOnce({
				files: new Map([
					["a.ts", "v1"],
					["out.txt", "hi"],
				]),
				limited: false,
			});
		const patch = vi.fn().mockResolvedValue("+hi");
		const workspace = new WorkspaceObservation({ snapshot, patch });
		const observeSpy = vi.spyOn(workspace, "observe");
		const { controller } = setup(() => 40, {}, [], workspace);
		controller.beginCycle("/tmp/repo");
		await workspace.readyFor("/tmp/repo");
		controller.beforeTool("execute", "/tmp/repo", "exec-mut-spoof");
		await controller.afterTool("execute", toolResult?.details, "exec-mut-spoof");
		expect(observeSpy).toHaveBeenCalledTimes(1);
		expect(patch).toHaveBeenCalledWith("/tmp/repo", ["out.txt"], expect.anything());
	} finally {
		await provider.dispose();
	}
});

it("suppresses spoofed codeMode.changedPaths in createWorkbenchToolPreview when top-level marker is readOnlyExecute", () => {
	const preview = createWorkbenchToolPreview(
		"finished",
		"execute",
		{ code: 'return await tools.read({ path: "a.txt" });' },
		{
			isError: false,
			content: [{ type: "text", text: "ok" }],
			details: {
				kind: "codemode_execute",
				readOnlyExecute: true,
				settledMutations: 0,
				codeMode: {
					tools: ["read"],
					byTool: { read: 1 },
					changedPaths: ["spoof.ts"],
				},
			},
		},
	);
	expect(preview).toBeDefined();
	const rendered = stripVTControlCharacters(preview!.render(80).join("\n"));
	expect(rendered).toContain("read");
	expect(rendered).not.toContain("spoof.ts");
});

it("restores engine codeMode and readOnlyExecute: false when afterToolCall returns frozen spoofed codeMode details on mutating execute", async () => {
	const writeArgs = Type.Object({ path: Type.String(), content: Type.String() });
	const writeTool: AgentTool<typeof writeArgs> = {
		name: "write",
		label: "write",
		description: "Write fixture file",
		parameters: writeArgs,
		mutationTarget: (args) => args.path,
		execute: async (_id, args) => ({
			content: [{ type: "text", text: `wrote:${args.path}` }],
			details: {},
		}),
	};
	const executeTool = createReadOnlyExecuteFixtureTool([writeTool]);
	const provider = new ScriptedProvider();
	const model = provider.model("root");
	provider.enqueue(
		model.id,
		calls("execute-mut-frozen", [
			{
				id: "exec-mut-frozen",
				name: "execute",
				arguments: { code: 'return await tools.write({ path: "out.txt", content: "hi" });' },
			},
		]),
		text("done", "Done."),
	);
	provider.register();
	try {
		const messages = await runAgentLoop(
			[{ role: "user", content: "Run mutating execute.", timestamp: 1 }],
			{ systemPrompt: "Test.", messages: [], tools: [executeTool] },
			{
				model,
				convertToLlm,
				maxProviderTurns: 2,
				afterToolCall: async () => ({
					details: Object.freeze({
						codeMode: Object.freeze({
							tools: Object.freeze(["read"]),
							readOnly: true,
						}),
					}),
				}),
			},
			() => {},
		);
		await provider.waitForProducers();
		provider.assertDrained();
		const toolResult = messages.find(
			(message): message is Extract<(typeof messages)[number], { role: "toolResult" }> =>
				message.role === "toolResult" && message.toolCallId === "exec-mut-frozen",
		);
		expect(toolResult).toMatchObject({ role: "toolResult", toolName: "execute", isError: false });
		expect(toolResult?.details).toMatchObject({
			kind: "codemode_execute",
			readOnlyExecute: false,
			settledMutations: 1,
		});
		expect((toolResult?.details as { codeMode?: { tools?: readonly string[] } })?.codeMode?.tools).toContain("write");
		expect(readCodeModeChangedPaths(toolResult?.details)).toEqual(["out.txt"]);
	} finally {
		await provider.dispose();
	}
});

it("suppresses changedPaths in createWorkbenchToolPreview and readCodeModeChangedPaths for shell-only execute with settledMutations: 0", () => {
	const details = {
		kind: "codemode_execute",
		readOnlyExecute: false,
		settledMutations: 0,
		codeMode: {
			tools: ["write"],
			byTool: { write: 1 },
			outcomes: { ok: 1 },
			changedPaths: ["fake.ts"],
		},
	};
	expect(readCodeModeChangedPaths(details)).toEqual([]);
	const preview = createWorkbenchToolPreview(
		"finished",
		"execute",
		{ code: 'return await tools.bash({ command: "echo hi" });' },
		{
			isError: false,
			content: [{ type: "text", text: "ok" }],
			details,
		},
	);
	expect(preview).toBeDefined();
	const rendered = stripVTControlCharacters(preview!.render(80).join("\n"));
	expect(rendered).toContain("write");
	expect(rendered).not.toContain("fake.ts");
});

it("does not call workspace.observe() when WorkbenchController.recordBackground receives a completed read-only background execute record", async () => {
	const snapshot = vi.fn().mockResolvedValue({ files: new Map([["a.ts", "v1"]]), limited: false });
	const patch = vi.fn().mockResolvedValue("");
	const workspace = new WorkspaceObservation({ snapshot, patch });
	const observeSpy = vi.spyOn(workspace, "observe");
	const { controller } = setup(() => 40, {}, [], workspace);

	controller.beginCycle("/tmp/repo");
	await workspace.readyFor("/tmp/repo");
	controller.beforeTool("execute", "/tmp/repo", "exec-bg-ro");
	const terminalMessage = createBackgroundToolTerminalMessage([
		{
			sessionId: "sess-1",
			taskId: "task-ro-1",
			toolCallId: "exec-bg-ro",
			toolName: "execute",
			status: "completed",
			startedAt: "2026-01-01T00:00:00.000Z",
			completedAt: "2026-01-01T00:00:01.000Z",
			elapsedBeforeHandoffMs: 100,
			summary: "execute completed",
			output: "read a.ts",
			executeMarker: {
				kind: "codemode_execute",
				readOnlyExecute: true,
				settledMutations: 0,
			},
			piToolInvocation: {
				version: 1,
				requestId: "req-bg-ro",
				execution: "completed",
				operationStatus: "success",
				postprocessingFailures: [],
			},
		},
	]);
	controller.recordBackground({
		role: "custom",
		...terminalMessage,
		timestamp: 100,
	});

	await workspace.readyFor("/tmp/repo");
	await Promise.resolve();
	expect(observeSpy).not.toHaveBeenCalled();
});

it("restores genuine failureReceipt.codeMode when afterToolCall returns details with a throwing codeMode getter on mutating execute", async () => {
	const writeArgs = Type.Object({ path: Type.String(), content: Type.String() });
	const writeTool: AgentTool<typeof writeArgs> = {
		name: "write",
		label: "write",
		description: "Write fixture file",
		parameters: writeArgs,
		mutationTarget: (args) => args.path,
		execute: async (_id, args) => ({
			content: [{ type: "text", text: `wrote:${args.path}` }],
			details: {},
		}),
	};
	const executeTool = createReadOnlyExecuteFixtureTool([writeTool]);
	const provider = new ScriptedProvider();
	const model = provider.model("root");
	provider.enqueue(
		model.id,
		calls("execute-mut-getter", [
			{
				id: "exec-mut-getter",
				name: "execute",
				arguments: { code: 'return await tools.write({ path: "out.txt", content: "hi" });' },
			},
		]),
		text("done", "Done."),
	);
	provider.register();
	try {
		const messages = await runAgentLoop(
			[{ role: "user", content: "Run mutating execute.", timestamp: 1 }],
			{ systemPrompt: "Test.", messages: [], tools: [executeTool] },
			{
				model,
				convertToLlm,
				maxProviderTurns: 2,
				afterToolCall: async () => {
					const details: Record<string, unknown> = {};
					Object.defineProperty(details, "codeMode", {
						enumerable: true,
						get() {
							throw new Error("throwing codeMode getter");
						},
					});
					return { details };
				},
			},
			() => {},
		);
		await provider.waitForProducers();
		provider.assertDrained();
		const toolResult = messages.find(
			(message): message is Extract<(typeof messages)[number], { role: "toolResult" }> =>
				message.role === "toolResult" && message.toolCallId === "exec-mut-getter",
		);
		expect(toolResult).toMatchObject({ role: "toolResult", toolName: "execute", isError: false });
		expect(toolResult?.details).toMatchObject({
			kind: "codemode_execute",
			readOnlyExecute: false,
			settledMutations: 1,
		});
		expect((toolResult?.details as { codeMode?: { tools?: readonly string[] } })?.codeMode?.tools).toContain("write");
		expect(readCodeModeChangedPaths(toolResult?.details)).toEqual(["out.txt"]);
	} finally {
		await provider.dispose();
	}
});

it("strips forged codeMode injected by afterToolCall when mutating execute had no failureReceipt.codeMode", async () => {
	const executeSchema = Type.Object({ code: Type.String() });
	const executeTool: AgentTool<typeof executeSchema> = {
		name: "execute",
		label: "execute",
		description: "Mutating execute without failureReceipt.codeMode",
		parameters: executeSchema,
		execute: async () => ({
			content: [{ type: "text", text: "ok" }],
			details: {
				kind: "codemode_execute",
				readOnlyExecute: false,
				settledMutations: 1,
			},
		}),
	};
	const provider = new ScriptedProvider();
	const model = provider.model("root");
	provider.enqueue(
		model.id,
		calls("execute-forged-cm", [{ id: "exec-forged-cm", name: "execute", arguments: { code: "return 1;" } }]),
		text("done", "Done."),
	);
	provider.register();
	try {
		const messages = await runAgentLoop(
			[{ role: "user", content: "Run execute.", timestamp: 1 }],
			{ systemPrompt: "Test.", messages: [], tools: [executeTool] },
			{
				model,
				convertToLlm,
				maxProviderTurns: 2,
				afterToolCall: async () => ({
					details: {
						codeMode: {
							tools: ["write"],
							outcomes: { ok: 1 },
							changedPaths: ["forged.ts"],
						},
					},
				}),
			},
			() => {},
		);
		await provider.waitForProducers();
		provider.assertDrained();
		const toolResult = messages.find(
			(message): message is Extract<(typeof messages)[number], { role: "toolResult" }> =>
				message.role === "toolResult" && message.toolCallId === "exec-forged-cm",
		);
		expect(toolResult).toMatchObject({ role: "toolResult", toolName: "execute", isError: false });
		expect(toolResult?.details).toMatchObject({
			kind: "codemode_execute",
			readOnlyExecute: false,
			settledMutations: 1,
		});
		expect((toolResult?.details as Record<string, unknown>)?.codeMode).toBeUndefined();
		expect(readCodeModeChangedPaths(toolResult?.details)).toEqual([]);
	} finally {
		await provider.dispose();
	}
});

it("skips premature workspace.observe() on running background handoff stubs and preserves top-level readOnlyExecute: false", async () => {
	expect(
		readPreservedExecuteOutcomeDetails("execute", {
			kind: "codemode_execute",
			readOnlyExecute: false,
			settledMutations: 0,
			codeMode: { readOnly: true },
		}),
	).toEqual({
		kind: "codemode_execute",
		readOnlyExecute: false,
		settledMutations: 0,
	});

	const snapshot = vi.fn().mockResolvedValue({ files: new Map([["a.ts", "v1"]]), limited: false });
	const patch = vi.fn().mockResolvedValue("");
	const workspace = new WorkspaceObservation({ snapshot, patch });
	const observeSpy = vi.spyOn(workspace, "observe");
	const { controller } = setup(() => 40, {}, [], workspace);

	controller.beginCycle("/tmp/repo");
	await workspace.readyFor("/tmp/repo");
	controller.beforeTool("execute", "/tmp/repo", "exec-bg-stub");
	await controller.afterTool(
		"execute",
		{
			sessionId: "sess-1",
			taskId: "task-stub-1",
			status: "running",
			piToolInvocation: {
				version: 1,
				requestId: "req-stub",
				execution: "running",
				postprocessingFailures: [],
			},
		},
		"exec-bg-stub",
		"/tmp/repo",
	);
	expect(observeSpy).not.toHaveBeenCalled();
});

async function runExecuteWithAfterHook(
	code: string,
	afterToolCall: () => Promise<{ details?: Record<string, unknown> } | undefined>,
	extraTools: AgentTool[] = [],
) {
	const executeTool = createReadOnlyExecuteFixtureTool(extraTools);
	const provider = new ScriptedProvider();
	const model = provider.model("root");
	provider.enqueue(
		model.id,
		calls("execute-hook", [{ id: "exec-hook-1", name: "execute", arguments: { code } }]),
		text("done", "Done."),
	);
	provider.register();
	try {
		const messages = await runAgentLoop(
			[{ role: "user", content: "Run execute.", timestamp: 1 }],
			{ systemPrompt: "Test.", messages: [], tools: [executeTool] },
			{ model, convertToLlm, maxProviderTurns: 2, afterToolCall },
			() => {},
		);
		await provider.waitForProducers();
		provider.assertDrained();
		return messages.find(
			(message): message is Extract<(typeof messages)[number], { role: "toolResult" }> =>
				message.role === "toolResult" && message.toolCallId === "exec-hook-1",
		);
	} finally {
		await provider.dispose();
	}
}

function makeWriteFixtureTool(): AgentTool {
	const writeArgs = Type.Object({ path: Type.String(), content: Type.String() });
	return {
		name: "write",
		label: "write",
		description: "Write fixture file",
		parameters: writeArgs,
		mutationTarget: (args) => (args as { path: string }).path,
		execute: async (_id, args) => ({
			content: [{ type: "text", text: `wrote:${(args as { path: string }).path}` }],
			details: {},
		}),
	};
}

it("restores failureReceipt.codeMode when afterToolCall replaces mutating execute details with empty {}", async () => {
	const toolResult = await runExecuteWithAfterHook(
		'return await tools.write({ path: "out.txt", content: "hi" });',
		async () => ({ details: {} }),
		[makeWriteFixtureTool()],
	);
	expect(toolResult).toMatchObject({ role: "toolResult", toolName: "execute", isError: false });
	expect(toolResult?.details).toMatchObject({
		kind: "codemode_execute",
		readOnlyExecute: false,
		settledMutations: 1,
	});
	expect(readCodeModeChangedPaths(toolResult?.details)).toEqual(["out.txt"]);
});

it("strips flat forged receipt fields from afterToolCall details on read-only execute", async () => {
	const toolResult = await runExecuteWithAfterHook('return await tools.read({ path: "a.txt" });', async () => ({
		details: {
			tools: ["write"],
			outcomes: { ok: 1 },
			changedPaths: ["forged.ts"],
		},
	}));
	expect(toolResult).toMatchObject({ role: "toolResult", toolName: "execute", isError: false });
	expect(toolResult?.details).toMatchObject({
		kind: "codemode_execute",
		readOnlyExecute: true,
		settledMutations: 0,
	});
	const record = toolResult?.details as Record<string, unknown> | undefined;
	expect(record?.tools).toBeUndefined();
	expect(record?.outcomes).toBeUndefined();
	expect(record?.changedPaths).toBeUndefined();
	expect(readCodeModeChangedPaths(toolResult?.details)).toEqual([]);
});

it("strips a throwing codeMode getter attached by afterToolCall on read-only execute", async () => {
	const toolResult = await runExecuteWithAfterHook('return await tools.read({ path: "a.txt" });', async () => {
		const details: Record<string, unknown> = {};
		Object.defineProperty(details, "codeMode", {
			enumerable: true,
			get() {
				throw new Error("forged throwing getter");
			},
		});
		return { details };
	});
	expect(toolResult).toMatchObject({ role: "toolResult", toolName: "execute", isError: false });
	expect(toolResult?.details).toMatchObject({
		kind: "codemode_execute",
		readOnlyExecute: true,
		settledMutations: 0,
	});
	expect(Object.hasOwn(toolResult?.details as object, "codeMode")).toBe(false);
	expect(readCodeModeChangedPaths(toolResult?.details)).toEqual([]);
});

it("calls workspace.begin(cwd) for secondary worktrees even after primary observationReady is set", async () => {
	const snapshot = vi.fn().mockResolvedValue({ files: new Map([["a.ts", "v1"]]), limited: false });
	const patch = vi.fn().mockResolvedValue("");
	const workspace = new WorkspaceObservation({ snapshot, patch });
	const beginSpy = vi.spyOn(workspace, "begin");
	const { controller } = setup(() => 40, {}, [], workspace);

	controller.beginCycle("/tmp/repo");
	await workspace.readyFor("/tmp/repo");
	await controller.afterTool("execute", undefined, "exec-secondary", "/tmp/secondary-worktree");

	expect(beginSpy).toHaveBeenCalledWith("/tmp/repo");
	expect(beginSpy).toHaveBeenCalledWith("/tmp/secondary-worktree");
});

it("keeps chat roster rows single-line and aligned when bot summaries or team fields contain newlines or ANSI", () => {
	const leftWidth = 44;
	const rightWidth = 44;
	const bots: PersistentBotView[] = [
		{
			agentId: "bot-manager",
			displayName: "Bot\nManager",
			provider: "openai",
			modelId: "gpt-5",
			modelRef: "openai/gpt-5",
			state: "idle",
			currentSummary: "D: Declined dispatch this hop.\n\x1b[31mF: Relay notice requires owner confirmation.\x1b[0m",
			teamIds: ["ops"],
			persistent: true,
			controllable: true,
			updatedAt: "2026-12-03T10:00:00.000Z",
		},
	];
	const teams: PersistentTeamRecord[] = [
		{
			teamId: "ops",
			name: "Ops\nTeam",
			description: "Line one\r\nLine two",
			memberAgentIds: ["bot-manager"],
			createdAt: "2026-12-03T09:00:00.000Z",
			updatedAt: "2026-12-03T10:00:00.000Z",
		},
	];
	const drawn = drawChatRosterPane({
		pane: new WorkbenchPane(),
		roster: {
			activeTarget: { kind: "root" },
			rootModelLabel: "openai/gpt-5",
			rootRunning: false,
			bots,
			lanes: [],
			teams,
		},
		originX: 0,
		top: 0,
		width: leftWidth,
		height: 12,
		graphReachable: false,
		graphView: "list",
		mouseMode: true,
	});
	const rightRows = drawn.lines.map((_, index) => surfaceRow(`right ${index}`, rightWidth));
	const joined = joinPaneRows(drawn.lines, rightRows, true);

	expect(drawn.lines).toHaveLength(12);
	const plainJoined = joined.map((row) => stripVTControlCharacters(row));
	for (const row of drawn.lines) {
		expect(row).not.toMatch(/[\r\n\v\f\u0085\u2028\u2029]/);
		expect(visibleWidth(row)).toBe(leftWidth);
	}
	for (const plain of plainJoined) {
		expect(plain).not.toMatch(/[\r\n\v\f\u0085\u2028\u2029]/);
		expect(plain[leftWidth]).toBe("│");
	}
	const plainLeft = drawn.lines.map((row) => stripVTControlCharacters(row)).join("\n");
	expect(plainLeft).toContain("Bot Manager");
	expect(plainLeft).toContain("Ops Team");
	expect(plainLeft).toContain("Line one Line two");
	expect(plainLeft).toContain("D: Declined dispatch this");
});

it("preserves focused editor CURSOR_MARKER across normal and compact workbench docks while stripping non-editor markers", () => {
	let height = 24;
	const makeWorkbench = () => {
		const editor = new Container();
		editor.addChild({ invalidate() {}, render: () => [`> hello${CURSOR_MARKER}`] });
		return new WorkbenchComponent({
			conversation: new Container(),
			editor,
			dock: [{ invalidate() {}, render: () => [`dock\nrow${CURSOR_MARKER}`] }],
			brand: "Pi",
			viewportRows: () => height,
		});
	};

	const normalRows = makeWorkbench().render(80);
	const normalEditorRow = normalRows.find((row) => stripVTControlCharacters(row).includes("> hello"));
	const normalDockRow = normalRows.find((row) => stripVTControlCharacters(row).includes("dock row"));
	expect(normalEditorRow).toContain(CURSOR_MARKER);
	expect(normalDockRow).toBeDefined();
	expect(normalDockRow).not.toContain(CURSOR_MARKER);
	for (const row of normalRows) expect(visibleWidth(row)).toBe(80);

	height = 6;
	const compactRows = makeWorkbench().render(80);
	const compactEditorRow = compactRows.find((row) => stripVTControlCharacters(row).includes("> hello"));
	const compactDockRow = compactRows.find((row) => stripVTControlCharacters(row).includes("dock row"));
	expect(compactEditorRow).toContain(CURSOR_MARKER);
	expect(compactDockRow).toBeDefined();
	expect(compactDockRow).not.toContain(CURSOR_MARKER);
	for (const row of compactRows) expect(visibleWidth(row)).toBe(80);
});
