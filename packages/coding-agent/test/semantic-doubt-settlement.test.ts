import "./setup-tool-catalog.ts";
import { describe, expect, it } from "vitest";
import type { SemanticDoubt, SemanticDoubtDecision } from "../src/core/system-one/semantic-doubts.ts";
import { doubtReason, type SemanticEvaluationRecord } from "../src/core/system-one/semantic-evaluation-ledger.ts";
import {
	type SemanticEvaluationDurableSink,
	SemanticPlaneHealthRecorder,
	semanticPlaneHealthValue,
} from "../src/core/system-one/semantic-plane-health.ts";
import { createSystemOneToolDefinition } from "../src/core/tools/systemone.ts";

function uncertaintyReader(listOwnSession: () => readonly SemanticDoubt[]) {
	type Dependencies = Parameters<typeof createSystemOneToolDefinition>;
	const tool = createSystemOneToolDefinition({} as Dependencies[0], {} as Dependencies[1], undefined, undefined, {
		listOwnSession,
		resolveOwnSession() {
			throw new Error("listing must not settle a question");
		},
	});
	return async (offset = 0, id?: string) => {
		const reply = await tool.execute("inspect", { action: "uncertainties", offset, id });
		const text = reply.content[0]!.text;
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16 * 1024);
		const page = JSON.parse(text);
		expect(page).toEqual(reply.details);
		return page as {
			total: number;
			uncertainties: SemanticDoubt[];
			jsonFragment?: string;
			next?: { action: "uncertainties"; offset: number; id: string };
			error?: string;
		};
	};
}

interface MemorySinkState {
	writes: number;
	failWrites: number;
	onRecord?: (decision: SemanticDoubtDecision) => void;
}

function memorySink(initialSession: string | (() => string) = "session-a") {
	const resolveSession = typeof initialSession === "function" ? initialSession : () => initialSession;
	const evaluationsBySession = new Map<string, SemanticEvaluationRecord[]>();
	const decisionsBySession = new Map<string, SemanticDoubtDecision[]>();
	const evaluationsFor = (session: string) => {
		const current = evaluationsBySession.get(session);
		if (current) return current;
		const created: SemanticEvaluationRecord[] = [];
		evaluationsBySession.set(session, created);
		return created;
	};
	const decisionsFor = (session: string) => {
		const current = decisionsBySession.get(session);
		if (current) return current;
		const created: SemanticDoubtDecision[] = [];
		decisionsBySession.set(session, created);
		return created;
	};
	const state: MemorySinkState = { writes: 0, failWrites: 0 };
	const sink: SemanticEvaluationDurableSink = {
		get sessionId() {
			return resolveSession();
		},
		readEvaluations: () => evaluationsFor(resolveSession()),
		readDoubtDecisions: () => decisionsFor(resolveSession()),
		recordDoubtDecision: (decision) => {
			state.writes++;
			if (state.failWrites > 0) {
				state.failWrites--;
				throw new Error("disk unavailable");
			}
			state.onRecord?.(decision);
			const decisions = decisionsFor(resolveSession());
			const existing = decisions.find(
				(item) => item.evaluationId === decision.evaluationId && item.question === decision.question,
			);
			if (existing) {
				if (JSON.stringify(existing) !== JSON.stringify(decision))
					throw new Error("Conflicting semantic doubt decision");
				return;
			}
			decisions.push(decision);
		},
		start: () => {},
		settle: (record) => {
			const evaluations = evaluationsFor(resolveSession());
			const index = evaluations.findIndex((item) => item.evaluationId === record.evaluationId);
			if (index >= 0) evaluations[index] = record;
			else evaluations.push(record);
		},
		noteVerdict: (evaluationId, verdict, reasons, questionStates) => {
			const evaluations = evaluationsFor(resolveSession());
			const index = evaluations.findIndex((item) => item.evaluationId === evaluationId);
			if (index < 0) return;
			const original = evaluations[index]!;
			evaluations[index] = {
				...original,
				verdict,
				...(reasons ? { reasons } : {}),
				...(questionStates !== undefined ? { questionStates } : {}),
			};
		},
		noteTrace: (evaluationId, trace) => {
			const evaluations = evaluationsFor(resolveSession());
			const index = evaluations.findIndex((item) => item.evaluationId === evaluationId);
			if (index < 0) return;
			evaluations[index] = { ...evaluations[index]!, trace };
		},
	};
	return {
		sink,
		state,
		evaluationsFor,
		decisionsFor,
		get evaluations() {
			return evaluationsFor(resolveSession());
		},
		get decisions() {
			return decisionsFor(resolveSession());
		},
	};
}

describe("automatic settlement of generic semantic doubts", () => {
	it("records conservative dispositions for generic retention questions with unique call ids", () => {
		const { sink, decisions, evaluations, state } = memorySink();
		const recorder = new SemanticPlaneHealthRecorder(() => 100);
		recorder.bindDurable(() => sink);
		const id = recorder.start({ programId: "retention_eval_v2" });
		recorder.settleOk(
			id,
			"evaluated",
			[doubtReason("keep_call::call-1: P(yes)=0.50 · unsure")],
			[
				{ question: "keep_call::call-1", uncertain: true, text: "keep_call::call-1: P(yes)=0.50 · unsure" },
				{ question: "keep_result::call-1", uncertain: true, text: "keep_result::call-1: P(yes)=0.50 · unsure" },
				{ question: "keep_call::call-2", uncertain: false, text: "keep_call::call-2: P(yes)=0.99 · pass" },
			],
		);
		expect(recorder.getHealth(true).unresolvedDoubts).toEqual([]);
		expect(recorder.listOwnSession()).toEqual([]);
		expect(semanticPlaneHealthValue(recorder.getHealth(true))).toBe("ok");
		expect(decisions).toHaveLength(2);
		expect(decisions.map((decision) => decision.question)).toEqual(["keep_call::call-1", "keep_result::call-1"]);
		for (const decision of decisions) {
			expect(decision).toMatchObject({ evaluationId: id, disposition: "conservative_path", decidedAt: 100 });
			expect(decision.workerTaskFit).toBeUndefined();
			expect(decision.reason).toContain(decision.question);
			expect(decision.evidence).toContain(decision.question);
			expect(decision.evidence).toContain(id);
			expect(decision.evidence).toContain("uncertain");
			expect(decision.evidence).toContain("no verification pass or new judgment");
		}
		expect(evaluations[0]?.verdict).toBe("evaluated");
		expect(evaluations[0]?.reasons).toEqual([doubtReason("keep_call::call-1: P(yes)=0.50 · unsure")]);
		const second = recorder.start({ programId: "retention_eval_v2" });
		recorder.settleOk(
			second,
			"evaluated",
			[doubtReason("keep_result::call-9: unsure")],
			[{ question: "keep_result::call-9", uncertain: true, text: "keep_result::call-9: unsure" }],
		);
		expect(recorder.getHealth(true).unresolvedDoubts).toEqual([]);
		expect(decisions.map((decision) => decision.question)).toContain("keep_result::call-9");
		expect(evaluations).toHaveLength(2);
		expect(state.writes).toBe(3);
	});

	it("keeps a doubt unresolved when saving fails and retries on the next settlement-owned path", () => {
		const { sink, decisions, state } = memorySink();
		const recorder = new SemanticPlaneHealthRecorder(() => 100);
		recorder.bindDurable(() => sink);
		state.failWrites = 1;
		const id = recorder.start({ programId: "retention_eval_v2" });
		recorder.settleOk(id, "evaluated", [doubtReason("keep_call::call-1: unsure")]);
		expect(decisions).toHaveLength(0);
		expect(recorder.getHealth(true).unresolvedDoubts?.map((doubt) => doubt.question)).toEqual(["keep_call::call-1"]);
		expect(recorder.getDurableFailure()).toBe("disk unavailable");
		expect(semanticPlaneHealthValue(recorder.getHealth(true))).toBe("ok · 1 uncertain");
		recorder.noteTrace(id, { decision: "retention keep", exit: "retain" });
		expect(decisions).toHaveLength(1);
		expect(recorder.getHealth(true).unresolvedDoubts).toEqual([]);
		expect(state.writes).toBe(2);
		state.failWrites = 1;
		const next = recorder.start({ programId: "retention_eval_v2" });
		recorder.settleOk(next, "evaluated", [doubtReason("keep_call::call-2: unsure")]);
		expect(recorder.getHealth(true).unresolvedDoubts).toHaveLength(1);
		expect(recorder.listOwnSession()).toHaveLength(1);
		expect(state.writes).toBe(3);
		recorder.settleAdvisoryDoubts();
		expect(recorder.listOwnSession()).toEqual([]);
		expect(recorder.getHealth(true).unresolvedDoubts).toEqual([]);
		expect(state.writes).toBe(4);
	});

	it("settles a doubt introduced by a late verdict once and keeps late traces and repeats immutable", () => {
		const { sink, decisions, state } = memorySink();
		const recorder = new SemanticPlaneHealthRecorder(() => 100);
		recorder.bindDurable(() => sink);
		const id = recorder.start({ programId: "system-one:postflight" });
		recorder.settleOk(id);
		expect(recorder.getHealth(true).unresolvedDoubts).toEqual([]);
		recorder.noteVerdict(id, "evaluated", [doubtReason("predicate: unsure")]);
		expect(recorder.getHealth(true).unresolvedDoubts).toEqual([]);
		expect(decisions).toHaveLength(1);
		expect(decisions[0]).toMatchObject({ evaluationId: id, question: "predicate", disposition: "conservative_path" });
		recorder.noteTrace(id, { decision: "postflight", exit: "doubt" });
		recorder.noteVerdict(id, "evaluated", [doubtReason("predicate: still unsure")]);
		expect(decisions).toHaveLength(1);
		expect(state.writes).toBe(1);
		expect(recorder.getHealth(true).unresolvedDoubts).toEqual([]);
	});

	it("saves an explicit decision after a failed automatic write and replays it without rewriting", () => {
		const { sink, decisions, state } = memorySink();
		const recorder = new SemanticPlaneHealthRecorder(() => 100);
		recorder.bindDurable(() => sink);
		state.failWrites = 1;
		const id = recorder.start({ programId: "retention_eval_v2" });
		recorder.settleOk(id, "evaluated", [doubtReason("keep_call::call-1: unsure")]);
		expect(recorder.getHealth(true).unresolvedDoubts).toHaveLength(1);
		expect(
			recorder.resolveOwnSession({
				evaluationId: id,
				question: "keep_call::call-1",
				disposition: "evidence_based_decision",
				reason: "The current result is proof for delivery.",
				evidence: "The call result is cited by the completion account.",
			}),
		).toEqual({ resolved: true });
		expect(decisions).toHaveLength(1);
		expect(decisions[0]?.disposition).toBe("evidence_based_decision");
		const reopened = new SemanticPlaneHealthRecorder(() => 200);
		reopened.bindDurable(() => sink);
		expect(reopened.getHealth(true).unresolvedDoubts).toEqual([]);
		expect(reopened.listOwnSession()).toEqual([]);
		expect(state.writes).toBe(2);
		expect(reopened.readOwnSessionDecision(id, "keep_call::call-1")?.disposition).toBe("evidence_based_decision");
	});

	it("replays recorded automatic decisions on a reopened recorder without writing again", () => {
		const { sink, decisions, state } = memorySink();
		const first = new SemanticPlaneHealthRecorder(() => 100);
		first.bindDurable(() => sink);
		const id = first.start({ programId: "retention_eval_v2" });
		first.settleOk(id, "evaluated", [doubtReason("keep_call::call-1: unsure")]);
		expect(decisions).toHaveLength(1);
		expect(state.writes).toBe(1);
		const reopened = new SemanticPlaneHealthRecorder(() => 200);
		reopened.bindDurable(() => sink);
		expect(reopened.getHealth(true).unresolvedDoubts).toEqual([]);
		expect(reopened.listOwnSession()).toEqual([]);
		expect(state.writes).toBe(1);
		expect(reopened.readOwnSessionDecision(id, "keep_call::call-1")).toEqual(decisions[0]);
		reopened.noteVerdict(id, "evaluated", [doubtReason("keep_call::call-1: different text")]);
		expect(state.writes).toBe(1);
		expect(decisions).toHaveLength(1);
		expect(reopened.getHealth(true).unresolvedDoubts).toEqual([]);
	});

	it("leaves worker_task_fit questions for an explicit reasoning outcome", () => {
		const { sink, decisions } = memorySink();
		const recorder = new SemanticPlaneHealthRecorder(() => 100);
		recorder.bindDurable(() => sink);
		const question = `worker_task_fit:${"a".repeat(64)}`;
		const id = recorder.start({ programId: "system-one:route_choice" });
		recorder.settleOk(
			id,
			"evaluated",
			[doubtReason(`${question}: open`)],
			[{ question, uncertain: true, text: `${question}: open` }],
		);
		expect(decisions).toHaveLength(0);
		expect(recorder.getHealth(true).unresolvedDoubts?.map((doubt) => doubt.question)).toEqual([question]);
		expect(recorder.listOwnSession()).toHaveLength(1);
		expect(
			recorder.resolveOwnSession({
				evaluationId: id,
				question,
				disposition: "conservative_path",
				reason: "Uncertain",
				evidence: "Missing model evidence",
			}),
		).toEqual({ resolved: false, reason: "invalid_record" });
		expect(decisions).toHaveLength(0);
		expect(
			recorder.resolveOwnSession({
				evaluationId: id,
				question,
				disposition: "evidence_based_decision",
				reason: "Reviewed the bound model against the full task evidence.",
				evidence: "The task evidence and model capacity support this task.",
				workerTaskFit: "adequate",
			}),
		).toEqual({ resolved: true });
		expect(recorder.listOwnSession()).toEqual([]);
		expect(decisions).toHaveLength(1);
		expect(recorder.readOwnSessionDecision(id, question)?.workerTaskFit).toBe("adequate");
		const reopened = new SemanticPlaneHealthRecorder(() => 200);
		reopened.bindDurable(() => sink);
		expect(reopened.getHealth(true).unresolvedDoubts).toEqual([]);
		expect(reopened.readOwnSessionDecision(id, question)?.workerTaskFit).toBe("adequate");
	});

	it("fences a stale uncertain settlement and gives a newer judgment its own decision", () => {
		const { sink, decisions } = memorySink();
		const recorder = new SemanticPlaneHealthRecorder(() => 100);
		recorder.bindDurable(() => sink);
		const stale = recorder.start({ programId: "retention_eval_v2" });
		const fresh = recorder.start({ programId: "retention_eval_v2" });
		recorder.settleOk(fresh, "evaluated", ["keep_call::call-1: P(yes)=0.99 · pass"]);
		recorder.settleOk(stale, "evaluated", [doubtReason("keep_call::call-1: unsure")]);
		expect(decisions).toHaveLength(0);
		expect(recorder.getHealth(true).unresolvedDoubts).toEqual([]);
		const newer = recorder.start({ programId: "retention_eval_v2" });
		recorder.settleOk(newer, "evaluated", [doubtReason("keep_call::call-1: unsure")]);
		expect(recorder.getHealth(true).unresolvedDoubts).toEqual([]);
		expect(decisions).toHaveLength(1);
		expect(decisions[0]).toMatchObject({ evaluationId: newer, question: "keep_call::call-1" });
	});

	it("preserves foreign session scopes and resets live doubts across session identity switches", () => {
		let session = "session-a";
		const { sink, state, decisionsFor } = memorySink(() => session);
		const recorder = new SemanticPlaneHealthRecorder(() => 100);
		recorder.bindDurable(() => sink);
		const foreign = recorder.start({
			programId: "retention_eval_v2",
			evaluationScope: { kind: "session", id: "session-b" },
		});
		recorder.settleOk(foreign, "evaluated", [doubtReason("keep_call::call-1: unsure")]);
		expect(decisionsFor("session-a")).toHaveLength(0);
		expect(recorder.getHealth(true).unresolvedDoubts?.map((doubt) => doubt.question)).toEqual(["keep_call::call-1"]);
		expect(
			recorder.resolveOwnSession({
				evaluationId: foreign,
				question: "keep_call::call-1",
				disposition: "conservative_path",
				reason: "Keep the conservative default.",
				evidence: "The foreign session owns this question.",
			}),
		).toEqual({ resolved: false, reason: "not_owned" });
		const own = recorder.start({ programId: "retention_eval_v2" });
		recorder.settleOk(own, "evaluated", [doubtReason("keep_result::call-2: unsure")]);
		expect(decisionsFor("session-a")).toHaveLength(1);
		expect(recorder.getHealth(true).unresolvedDoubts?.map((doubt) => doubt.question)).toEqual(["keep_call::call-1"]);
		session = "session-b";
		expect(recorder.getHealth(true).unresolvedDoubts).toEqual([]);
		expect(recorder.getHealth(true).state).toBe("unknown");
		session = "session-a";
		expect(recorder.getHealth(true).unresolvedDoubts?.map((doubt) => doubt.question)).toEqual(["keep_call::call-1"]);
		expect(state.writes).toBe(1);
	});

	it("keeps list and status pure, then settles older history once on session recovery", () => {
		const { sink, decisions, state } = memorySink("session-a");
		const legacy: SemanticEvaluationRecord = {
			evaluationId: "legacy-question",
			programId: "check",
			label: "check",
			startedAt: 1,
			endedAt: 2,
			durationMs: 1,
			outcome: "ok",
			verdict: "evaluated",
			reasons: [doubtReason("predicate: unsure")],
		};
		sink.settle(legacy);
		const recorder = new SemanticPlaneHealthRecorder(() => 100);
		recorder.bindDurable(() => sink);
		for (let index = 0; index < 3; index++) {
			const health = recorder.getHealth(true);
			expect(health.state).toBe("ok");
			expect(health.unresolvedDoubts?.map((doubt) => doubt.question)).toEqual(["predicate"]);
			expect(state.writes).toBe(0);
			expect(decisions).toHaveLength(0);
		}
		expect(semanticPlaneHealthValue(recorder.getHealth(true))).toBe("ok · 1 uncertain");
		expect(recorder.listOwnSession()).toHaveLength(1);
		expect(state.writes).toBe(0);
		recorder.settleAdvisoryDoubts();
		recorder.settleAdvisoryDoubts();
		expect(recorder.listOwnSession()).toEqual([]);
		expect(state.writes).toBe(1);
		expect(decisions).toHaveLength(1);
		expect(decisions[0]).toMatchObject({
			evaluationId: "legacy-question",
			question: "predicate",
			disposition: "conservative_path",
			decidedAt: 2,
		});
		for (let index = 0; index < 3; index++) {
			expect(recorder.getHealth(true).unresolvedDoubts).toEqual([]);
			expect(state.writes).toBe(1);
		}
	});

	it("returns a complete oversized question and rejects a continuation after its row changes", async () => {
		const large = {
			evaluationId: "a",
			question: '問"'.repeat(12000),
			label: "check",
			text: "open",
			programId: "test",
			at: 1,
		};
		const rows = [large, { ...large, evaluationId: "b", question: "next" }];
		const read = uncertaintyReader(() => rows);
		let page = await read();
		const next = page.next!;
		expect(next).toMatchObject({ action: "uncertainties", offset: 0 });
		let json = page.jsonFragment!;
		for (let i = 0; page.next?.offset === 0 && i < 20; i++) {
			page = await read(page.next.offset, page.next.id);
			json += page.jsonFragment;
		}
		expect(JSON.parse(json)).toEqual(large);
		const boundary = page.next!;
		expect(boundary.offset).toBe(1);
		expect((await read(1)).error).toContain("Restart");
		expect((await read(1, next.id)).error).toContain("Restart");
		expect((await read(boundary.offset, boundary.id)).uncertainties).toEqual([rows[1]]);
		rows.shift();
		expect((await read(next.offset, next.id)).error).toContain("Restart");
		expect((await read(boundary.offset, boundary.id)).error).toContain("Restart");
		expect((await read()).uncertainties).toEqual(rows);
	});

	it("invalidates whole-row continuations when another question replaces a resolved one", async () => {
		const row = {
			evaluationId: "a",
			question: "a".repeat(9000),
			label: "check",
			text: "open",
			programId: "test",
			at: 1,
		};
		const rows = [row, { ...row, evaluationId: "b" }];
		const read = uncertaintyReader(() => rows);
		const { next } = await read();
		expect(next?.offset).toBe(1);
		expect((await read(0, next!.id)).error).toContain("Restart");
		expect((await read(1, next!.id)).uncertainties).toEqual([rows[1]]);
		rows.shift();
		rows.push({ ...row, evaluationId: "c" });
		expect((await read(1, next!.id)).error).toContain("Restart");
		expect((await read()).uncertainties).toEqual([rows[0]]);
	});

	it("recovers 858 distinct questions atomically, retries a failed save and never rewrites them on restart", async () => {
		const { sink, decisions, evaluations, state } = memorySink();
		for (let i = 0; i < 858; i++)
			evaluations.push({
				evaluationId: `eval-${i}`,
				programId: "check",
				label: "check",
				startedAt: i,
				endedAt: i + 1,
				durationMs: 1,
				outcome: "ok",
				verdict: "evaluated",
				reasons: [doubtReason(`question-${i}: unsure`)],
			});
		let attempts = 0;
		sink.recordDoubtDecisions = (batch) => {
			if (++attempts === 1) throw new Error("disk unavailable");
			decisions.push(...batch);
		};
		const open = () => {
			const recorder = new SemanticPlaneHealthRecorder();
			recorder.bindDurable(() => sink);
			recorder.settleAdvisoryDoubts();
			return recorder;
		};
		const recorder = open();
		const pending = recorder.listOwnSession();
		expect(pending).toHaveLength(858);
		const read = uncertaintyReader(() => recorder.listOwnSession());
		const seen: SemanticDoubt[] = [];
		let page = await read();
		for (;;) {
			expect(page.total).toBe(858);
			expect(page.uncertainties.length).toBeGreaterThan(0);
			seen.push(...page.uncertainties);
			if (!page.next) break;
			expect(page.next.offset).toBe(seen.length);
			expect(seen.length).toBeLessThan(pending.length);
			page = await read(page.next.offset, page.next.id);
		}
		expect(seen).toEqual(pending);
		expect(decisions).toHaveLength(0);
		recorder.settleAdvisoryDoubts();
		expect(recorder.listOwnSession()).toHaveLength(0);
		expect(await read()).toMatchObject({ total: 0, uncertainties: [] });
		expect(new Set(decisions.map((decision) => decision.question)).size).toBe(858);
		expect(open().listOwnSession()).toHaveLength(0);
		expect(attempts).toBe(2);
		expect(state.writes).toBe(0);
	});

	it("keeps failed single writes for retry without starving other questions", () => {
		const { sink, decisions, state } = memorySink();
		const recorder = new SemanticPlaneHealthRecorder();
		recorder.bindDurable(() => sink);
		const id = recorder.start({ programId: "check" });
		state.failWrites = 1;
		recorder.settleOk(id, "evaluated", [doubtReason("first: unsure"), doubtReason("second: unsure")]);
		expect(recorder.listOwnSession().map((d) => d.question)).toEqual(["first"]);
		expect(decisions.map((d) => d.question)).toEqual(["second"]);
		recorder.settleAdvisoryDoubts();
		expect(decisions.map((d) => d.question)).toEqual(["second", "first"]);
		expect(recorder.listOwnSession()).toEqual([]);
	});

	it("never transfers a pending batch to a session switched during the key lookup", () => {
		let session = "a";
		const { sink, decisionsFor } = memorySink(() => session);
		const recorder = new SemanticPlaneHealthRecorder();
		recorder.bindDurable(
			() => sink,
			() => session,
		);
		const id = recorder.start({ programId: "check" });
		sink.readSettledDoubtKeys = (evaluationId) => {
			if (evaluationId === id) session = "b";
			return [];
		};
		sink.recordDoubtDecisions = (batch) => {
			decisionsFor(session).push(...batch);
		};
		recorder.settleOk(id, "evaluated", [doubtReason("one: unsure"), doubtReason("two: unsure")]);
		expect(recorder.getSessionIdentity()).toBe("b");
		expect(decisionsFor("b")).toEqual([]);
		session = "a";
		delete sink.readSettledDoubtKeys;
		recorder.settleAdvisoryDoubts();
		expect(decisionsFor("a")).toHaveLength(2);
		expect(recorder.listOwnSession()).toEqual([]);
	});

	it("does not recurse when the durable sink calls back into the recorder", () => {
		const { sink, decisions, state } = memorySink();
		const recorder = new SemanticPlaneHealthRecorder(() => 100);
		recorder.bindDurable(() => sink);
		let nested = 0;
		state.onRecord = () => {
			nested++;
			recorder.getHealth(true);
			recorder.listOwnSession();
		};
		const id = recorder.start({ programId: "retention_eval_v2" });
		recorder.settleOk(id, "evaluated", [doubtReason("keep_call::call-1: unsure")]);
		expect(nested).toBe(1);
		expect(state.writes).toBe(1);
		expect(decisions).toHaveLength(1);
		expect(recorder.getHealth(true).unresolvedDoubts).toEqual([]);
	});
});
