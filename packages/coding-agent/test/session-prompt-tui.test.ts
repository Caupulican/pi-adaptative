import { stripVTControlCharacters } from "node:util";
import { beforeAll, expect, it, vi } from "vitest";
import type { LiveWorkerLaneRecord } from "../src/core/delegation/worker-queue-view.ts";
import { interfaceLanguage, interfaceText, setInterfaceLanguage } from "../src/core/language/interface-text.ts";
import type { DelegateToolDetails } from "../src/core/tools/delegate.ts";
import { delegatePanelModel } from "../src/core/tools/delegate-panel.ts";
import { executeDelegateStatusAction } from "../src/core/tools/delegate-status.ts";
import { renderOrchestrationPanelLines } from "../src/core/tools/orchestration-panel.ts";
import {
	PROACTIVE_ANGLE_CUSTOM_TYPE,
	ROUTINE_SESSION_PROMPT_TYPE,
} from "../src/kernel/session/parent-input-custom-types.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";
import { theme } from "../src/presentation/theme-model.ts";

beforeAll(() => initTheme("dark"));

it("omits the model's nudge from direct custom previews even after expansion and redraw", () => {
	const renderer = vi.fn();
	const preview = new CustomMessageComponent(
		{
			role: "custom",
			customType: PROACTIVE_ANGLE_CUSTOM_TYPE,
			content: "private nudge",
			display: true,
			timestamp: 1,
		},
		renderer,
	);
	expect(preview.render(100)).toEqual([]);
	preview.setExpanded(true);
	preview.invalidate();
	expect(preview.render(100)).toEqual([]);
	expect(renderer).not.toHaveBeenCalled();
});

it("shows a localized scheduled check without exposing its prompt or parent metadata", async () => {
	const previous = interfaceLanguage();
	try {
		for (const [language, expected] of [
			["en", "Scheduled check due · daily-check"],
			["pt-BR", "Verificação agendada pendente · daily-check"],
		] as const) {
			await setInterfaceLanguage(language);
			const component = new CustomMessageComponent({
				role: "custom",
				customType: ROUTINE_SESSION_PROMPT_TYPE,
				content: "private prompt",
				display: true,
				timestamp: 1,
				details: { parentInput: { deliveryId: "private metadata" }, originalDetails: { routineId: "daily-check" } },
			});
			const text = component.render(120).map(stripVTControlCharacters).join("\n");
			expect(text).toContain(expected);
			expect(text).not.toContain("private prompt");
			expect(text).not.toContain("private metadata");
			component.setExpanded(true);
			expect(component.render(120).map(stripVTControlCharacters).join("\n")).toContain(expected);
		}
		await setInterfaceLanguage("en");
		const invalid = new CustomMessageComponent({
			role: "custom",
			customType: ROUTINE_SESSION_PROMPT_TYPE,
			content: "private prompt",
			display: true,
			timestamp: 1,
			details: { routineId: "bad\nsecret" },
		});
		const text = invalid.render(120).map(stripVTControlCharacters).join("\n");
		expect(text).toContain("Scheduled check due");
		expect(text).not.toContain("secret");
		expect(text).not.toContain("private prompt");
	} finally {
		await setInterfaceLanguage(previous);
	}
});

it("keeps mailbox IDs and quoted claims in the model handoff, not the agent notification", async () => {
	const previous = interfaceLanguage();
	const laneId = `mailbox-turn-${"a".repeat(64)}`;
	const message = {
		role: "custom" as const,
		customType: "background-worker-completion",
		content: `Model handoff: ${laneId}`,
		display: true,
		timestamp: 1,
		details: { records: [{ laneId, status: "succeeded", modelRef: "provider/model", claim: { summary: laneId } }] },
	};
	const row = (component: CustomMessageComponent) =>
		component.render(300).map(stripVTControlCharacters).join("").trim();
	try {
		for (const [language, expected] of [
			["pt-BR", "Um agente enviou uma mensagem"],
			["en", "An agent sent a message"],
		] as const) {
			await setInterfaceLanguage(language);
			const component = new CustomMessageComponent(message);
			expect(row(component)).toBe(`• ${expected}`);
			component.setExpanded(true);
			expect(row(component)).toBe(`• ${expected}`);
			const replay = new CustomMessageComponent({
				...message,
				details: { parentInput: { deliveryId: laneId }, originalDetails: message.details },
			});
			expect(row(replay)).toBe(`• ${expected}`);
		}
		expect(message.details.records[0].laneId).toBe(laneId);
		expect(message.content).toContain(laneId);
		const batch = new CustomMessageComponent({
			...message,
			details: {
				records: [
					...message.details.records,
					{ laneId: "second", status: "succeeded", claim: { parentReviewRequired: true } },
					{ laneId: "third", status: "timeout" },
					{ laneId: "fourth", status: "canceled" },
				],
				summary: { kind: "agent", totalCount: 12, attentionCount: 1, failedCount: 1, canceledCount: 1 },
			},
		});
		expect(row(batch)).toBe(
			"• 9 agents sent messages | 1 agent needs verification | 1 agent failed | 1 agent canceled",
		);
		const malformed = new CustomMessageComponent({
			...message,
			details: { ...message.details, summary: { kind: "agent", totalCount: -1 } },
		});
		expect(row(malformed)).toBe("• Background agent activity unavailable");
		const tool = new CustomMessageComponent({
			...message,
			customType: "background-tool-completion",
			details: { records: [{ taskId: "build", status: "completed" }] },
		});
		expect(row(tool)).toBe("• 1 background task succeeded [build]");
	} finally {
		await setInterfaceLanguage(previous);
	}
});

it("counts waiting worker attempts once and shows live execution facts only for running work", () => {
	const open = { type: "worker", status: "running", startedAt: "2026-01-01", toolCalls: 7 } as const;
	const queue = { queueRank: { rank: 2, total: 3 }, waitReason: "dependencies", blockedBy: ["first"] };
	const records: LiveWorkerLaneRecord[] = [
		{ ...open, laneId: "lease", workerWait: "leased" },
		{ ...open, laneId: "retry", agentStatus: "suspended", reasonCode: "retry_scheduled:rate_limit" },
		{ ...open, ...queue, laneId: "resume", workerWait: "resuming" },
		{ ...open, laneId: "verify", workerWait: "verification", agentStatus: "suspended" },
		{ ...open, ...queue, laneId: "new", status: "queued", worktreeLaneKey: "checkout" },
		{ ...open, ...queue, laneId: "awake", reasonCode: "retry_scheduled:rate_limit" },
		{ ...open, ...queue, laneId: "ended", status: "canceled", agentStatus: "suspended" },
	];
	const observeExposedTerminalRecords = vi.fn();
	const deps = {
		getLaneRecords: () => records,
		getWorkerClaimSnapshot: () => undefined,
		observeExposedTerminalRecords,
	};
	const result = executeDelegateStatusAction("status", {}, deps);
	const text = result.content[0].text;
	expect(text).toContain(
		"1 running, 1 queued, 1 leased, 1 suspended, 1 resuming, 1 awaiting verification, 1 terminal",
	);
	expect(text).toContain("retry: suspended, retrying after transient rate_limit");
	expect(text).toContain("resume: resuming [queue 2/3 | dependencies | blockedBy:first | isolation:unknown]");
	expect(text).toContain("new: queued [queue 2/3 | dependencies | blockedBy:first | isolation:worktree]");
	expect(text).toMatch(/awake: running \[\d+s \| 7 tools .*isolation:unknown/u);
	expect(text.match(/7 tools/gu)).toHaveLength(1);
	expect(text).toMatch(/ended: canceled\n/u);
	expect(result.details).toMatchObject({
		running: 1,
		queued: 1,
		leased: 1,
		suspended: 1,
		resuming: 1,
		verification: 1,
		terminal: 1,
	});
	expect(result.details.lanes?.[1]).toMatchObject({ status: "running", workerWait: "suspended", h: ["SUSPENDED"] });
	expect(result.details.lanes?.[2]).toMatchObject({ workerWait: "resuming", waitReason: "dependencies" });
	expect(result.details.lanes?.[4]?.h).toEqual(["QUEUED"]);
	expect(result.details.lanes?.[5]?.reasonCode).toBeUndefined();
	expect(result.details.lanes?.[5]?.waitReason).toBeUndefined();
	expect(result.details.lanes?.[5]?.h).toBeUndefined();
	expect(result.details.lanes?.[6]?.workerWait).toBeUndefined();
	expect(delegatePanelModel(result.details).rows?.map((row) => row.status)).toEqual([
		"pending",
		"pending",
		"pending",
		"pending",
		"queued",
		"running",
		"canceled",
	]);
	expect(observeExposedTerminalRecords).toHaveBeenCalledWith([records[6]]);
	const verification = executeDelegateStatusAction("status", { laneId: "verify" }, deps);
	expect(verification.details).toMatchObject({ status: "running", workerWait: "verification" });
	expect(verification.details.lanes?.[0]?.h).toBeUndefined();
	expect(delegatePanelModel(verification.details)).toMatchObject({
		status: "pending",
		summary: ["1 awaiting verification"],
	});
	expect(observeExposedTerminalRecords).toHaveBeenCalledTimes(1);
	const ended = executeDelegateStatusAction("status", { laneId: "ended" }, deps);
	expect(delegatePanelModel(ended.details)).toMatchObject({ status: "cancelled", summary: ["1 terminal"] });
	expect(observeExposedTerminalRecords).toHaveBeenCalledTimes(2);
});

it("shows pending admissions and legacy holds without inferring execution from missing status", () => {
	const legacy = delegatePanelModel({
		started: true,
		kind: "overview",
		action: "status",
		running: 1,
		lanes: [{ type: "worker", laneId: "old", status: "running", agentStatus: "suspended", unreviewed: false }],
	});
	expect(legacy).toMatchObject({ status: "pending", summary: ["1 suspended"] });
	const dispatch = { started: true, laneId: "child" };
	expect(delegatePanelModel(dispatch)).toMatchObject({
		status: "pending",
		rows: [{ status: "pending", meta: ["status unknown"] }],
	});
	expect(delegatePanelModel({ ...dispatch, status: "queued" })).toMatchObject({
		action: "admitted",
		status: "pending",
		rows: [{ status: "queued" }],
	});
	expect(delegatePanelModel({ ...dispatch, status: "running", workerWait: "leased" })).toMatchObject({
		status: "pending",
		rows: [{ status: "pending", meta: ["leased"] }],
	});
	expect(delegatePanelModel({ ...dispatch, status: "running" }).status).toBe("running");
	expect(delegatePanelModel({ ...dispatch, status: "canceled", workerWait: "leased" })).toMatchObject({
		status: "cancelled",
		rows: [{ status: "canceled", meta: [] }],
	});
	const fanout = delegatePanelModel({
		started: true,
		fanout: {
			groupId: "fo-12345678",
			kind: "partition",
			members: [
				{ memberId: "one", laneId: "one", status: "running", workerWait: "verification" },
				{ memberId: "two", skipReason: "worker_start_failed" },
				{ memberId: "three", laneId: "three", status: "queued" },
			],
		},
	});
	expect(fanout).toMatchObject({ status: "warning", summary: ["1 queued", "1 awaiting verification"] });
	expect(fanout.rows?.map((row) => row.status)).toEqual(["pending", "blocked", "queued"]);
	expect(fanout.rows?.[1]?.meta).toEqual(["not started (worker_start_failed)"]);
});

it("hides routing keys in expanded delegate rows while keeping model status and review identities intact", () => {
	const expanded = (details: DelegateToolDetails) =>
		renderOrchestrationPanelLines(theme, delegatePanelModel(details), 300, true)
			.map(stripVTControlCharacters)
			.join("\n");
	for (const prefix of ["mailbox", "native"]) {
		const laneId = `${prefix}-turn-${"a".repeat(64)}`;
		const label = "Check release notes";
		const deps = {
			getLaneRecords: () => [{ laneId, label, type: "worker" as const, status: "succeeded" as const }],
			getWorkerClaimSnapshot: () => undefined,
			acknowledgeWorkerReview: (requestId: string) => ({ ok: true as const, requestId, reviewedAt: "2026-01-01" }),
		};
		for (const action of ["status", "review"] as const) {
			const result = executeDelegateStatusAction(action, { laneId }, deps);
			const text = expanded(result.details);
			expect(text).toContain(action === "status" ? label : interfaceText().agentsOverlay.unnamedTask);
			expect(text).not.toContain(laneId);
			expect(result.content[0].text).toContain(laneId);
			expect(result.details.laneId).toBe(laneId);
		}
		const dispatch = { started: true, laneId, label };
		expect(expanded(dispatch)).toContain(label);
		expect(expanded(dispatch)).not.toContain(laneId);
		const waiting = {
			laneId,
			label,
			type: "worker" as const,
			status: "queued" as const,
			waitReason: `dependencies: ${laneId}`,
		};
		const queued = executeDelegateStatusAction("status", { laneId }, { ...deps, getLaneRecords: () => [waiting] });
		expect(queued.details.lanes?.[0]?.waitReason).toBe(waiting.waitReason);
		expect(expanded(queued.details)).not.toContain(laneId);
		expect(expanded({ ...dispatch, ...waiting })).not.toContain(laneId);
		expect(expanded({ ...dispatch, label: laneId })).toContain(interfaceText().agentsOverlay.unnamedTask);
		expect(expanded({ ...dispatch, laneId: "worker-1" })).toContain("worker-1");
	}
});

it("keeps ordinary routine result summaries", async () => {
	const previous = interfaceLanguage();
	try {
		await setInterfaceLanguage("en");
		const component = new CustomMessageComponent({
			role: "custom",
			customType: "routine-completion",
			content: "private report",
			display: true,
			timestamp: 1,
			details: { routineId: "daily-check", outcome: "succeeded" },
		});
		const text = component.render(120).map(stripVTControlCharacters).join("\n");
		expect(text).toContain("Routine daily-check succeeded");
		expect(text).not.toContain("private report");
	} finally {
		await setInterfaceLanguage(previous);
	}
});
