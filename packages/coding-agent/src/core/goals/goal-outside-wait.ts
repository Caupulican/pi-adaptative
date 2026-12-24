/**
 * Goal outside wait: whether an open requirement waits on outside state (CI, release, deployment, review, another process),
 * so continuation tells the model to read that state and bind a watch instead of spending passes. Code decides facts;
 * System One answers off-turn once per goal, requirement, and text, persisted in the watch ledger for synchronous snapshots.
 */

import { YES_NO_BANDS } from "../../kernel/decision/thresholds.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import { sha256Hex, sha256Json } from "../../kernel/utils/sha256.ts";
import { interfaceText } from "../language/interface-text.ts";
import { wrapUntrustedText } from "../security/untrusted-boundary.ts";
import { ACCEPT_ABSENCE_AT, ACCEPT_AT, noulProbability } from "../system-one/answer-acceptance.ts";
import type { OperationEffectEngine, OperationEvaluation } from "../system-one/operation-classifier.ts";
import { noteDecisionTrace } from "../system-one/semantic-evaluation-ledger.ts";
import type { RequirementWaitAnswer, SessionRequirementJudgment } from "../watches/session-watch-ledger.ts";
import { requirementKey } from "./goal-acceptance.ts";
import { evaluateGoalJudgment } from "./goal-judgment.ts";
import { type GoalState, isGoalExecutionActive, type Requirement } from "./goal-state.ts";
import { currentGoalRequirements } from "./requirement-proof.ts";

export const GOAL_OUTSIDE_WAIT_PROGRAM = {
	schema_version: "2.0",
	program_id: "S1-GOAL-OUTSIDE-WAIT",
	description: "Whether a goal requirement is met only once something outside the session reaches a state.",
	decisions: [
		{
			id: "waits_on_outside_state",
			instruction:
				"Is `requirement` met only once something outside this session reaches a state that the session's own next step cannot bring about, such as a CI run or workflow finishing, a release being published, a deployment, a review or another process, so that working on it now means waiting on that state?",
			criteria: {
				true: "The requirement depends on an external process, system, or event outside this session reaching a state the session's next step cannot directly complete (for example CI/workflow completion, release publication, deployment, review, or an external service/process).",
				false: "The requirement can be fulfilled directly by work inside this session (such as editing files, running local checks/builds, answering, or summarizing) without waiting on an external state transition.",
			},
		},
		{
			id: "requirement_evidence_sufficient",
			instruction:
				"Can you tell from `requirement` whether fulfilling it waits on outside state? Concise goal requirements that name a concrete task, check, release, or local deliverable are sufficient; answer no only when it is cut off or an opaque fragment.",
			criteria: {
				true: "The requirement names a concrete task, deliverable, check, external event, or end state well enough to judge whether fulfilling it waits on outside state, even if written concisely.",
				false: "The requirement is cut off, garbled, or an opaque placeholder with no readable action or target state.",
			},
		},
	],
} as const;

/** Why a requirement was or was not taken to wait on outside state, in order. */
type GoalOutsideWaitExit = "unasked" | RequirementWaitAnswer;

const DRIVING_QUESTIONS: Readonly<Record<RequirementWaitAnswer, readonly string[]>> = {
	evidence_insufficient: ["requirement_evidence_sufficient"],
	waits_outside: ["waits_on_outside_state", "requirement_evidence_sufficient"],
	within_session: ["waits_on_outside_state", "requirement_evidence_sufficient"],
	open: ["waits_on_outside_state", "requirement_evidence_sufficient"],
};

export interface GoalOutsideWaitPorts {
	engine(): OperationEffectEngine | undefined;
	goal(): GoalState | undefined;
	linked(goalId: string): ReadonlySet<string>;
	saved(): readonly SessionRequirementJudgment[];
	save(judgment: SessionRequirementJudgment): void;
	now(): number;
	warn(message: string): void;
	isDisposed(): boolean;
}

function questionKey(goal: Pick<GoalState, "goalId" | "userGoal">, requirement: Requirement): string {
	return sha256Json([goal.goalId, goal.userGoal, requirementKey(requirement)]);
}

export class GoalOutsideWait {
	private readonly ports: GoalOutsideWaitPorts;
	private pass: Promise<void> | undefined;
	private passAgain = false;
	private outageReported = false;
	private readonly closing = new AbortController();

	constructor(ports: GoalOutsideWaitPorts) {
		this.ports = ports;
	}

	scheduleCheck(): void {
		if (this.closing.signal.aborted || this.ports.isDisposed()) return;
		if (this.pass) {
			this.passAgain = true;
			return;
		}
		const pass = this.judgeOpenRequirements().catch((error: unknown) => this.reportOutage(error));
		this.pass = pass;
		void pass.finally(() => {
			if (this.pass === pass) this.pass = undefined;
			if (this.passAgain) {
				this.passAgain = false;
				this.scheduleCheck();
			}
		});
	}

	noteWatchEnded(): void {
		this.scheduleCheck();
	}

	waitsOutside(state: GoalState): string[] {
		const answers = this.answers();
		return currentGoalRequirements(state).flatMap((requirement) =>
			requirement.status === "open" && answers.get(questionKey(state, requirement)) === "waits_outside"
				? [requirement.id]
				: [],
		);
	}

	private answers(): Map<string, RequirementWaitAnswer> {
		return new Map(this.ports.saved().map((judgment) => [judgment.question, judgment.answer]));
	}

	async stop(): Promise<void> {
		this.closing.abort();
		while (this.pass) await this.pass;
	}

	private unasked():
		| { engine: OperationEffectEngine; goalId: string; userGoal: string; requirements: Requirement[] }
		| undefined {
		const goal = this.ports.goal();
		const engine = this.ports.engine();
		if (!goal || !engine || !isGoalExecutionActive(goal.status)) return undefined;
		const linked = this.ports.linked(goal.goalId);
		const answers = this.answers();
		const requirements = currentGoalRequirements(goal).filter(
			(requirement) =>
				requirement.status === "open" &&
				!linked.has(requirement.id) &&
				!answers.has(questionKey(goal, requirement)),
		);
		return requirements.length > 0
			? { engine, goalId: goal.goalId, userGoal: goal.userGoal, requirements }
			: undefined;
	}

	private async judgeOpenRequirements(): Promise<void> {
		const asked = this.unasked();
		if (!asked) return;
		for (const requirement of asked.requirements) {
			if (this.closing.signal.aborted || this.ports.isDisposed()) return;
			const exit = await this.judge(asked.engine, requirement, asked.userGoal);
			if (exit !== "unasked")
				this.ports.save({
					goalId: asked.goalId,
					requirementId: requirement.id,
					question: questionKey(asked, requirement),
					answer: exit,
					at: this.ports.now(),
				});
		}
	}

	private async judge(
		engine: OperationEffectEngine,
		requirement: Requirement,
		goalUserGoal?: string,
	): Promise<GoalOutsideWaitExit> {
		const options: Parameters<typeof evaluateGoalJudgment>[3] & { readonly tier: "advisory" } = {
			consequence: "low",
			signal: this.closing.signal,
			occupancy: "background",
			tier: "advisory",
		};
		const trimmedObjective = typeof goalUserGoal === "string" ? goalUserGoal.trim() : "";
		const includeObjective = trimmedObjective.length > 0 && trimmedObjective !== requirement.text.trim();
		const evaluation: OperationEvaluation = await evaluateGoalJudgment(
			engine,
			GOAL_OUTSIDE_WAIT_PROGRAM,
			{
				...(includeObjective
					? {
							goal_objective: wrapUntrustedText(goalUserGoal!, "goal-objective", {
								nonce: sha256Hex(goalUserGoal!).slice(0, 32),
							}),
						}
					: {}),
				requirement: wrapUntrustedText(requirement.text, "goal-requirement", {
					nonce: sha256Hex(requirement.text).slice(0, 32),
				}),
			},
			options,
		);
		const waits = noulProbability(evaluation.answers?.waits_on_outside_state);
		const sufficient = noulProbability(evaluation.answers?.requirement_evidence_sufficient);
		// Live ledger measured 0/11 evaluations reaching 0.90 on `requirement_evidence_sufficient` (max 0.61).
		// Outside-wait hints write no goal state and fail closed on `waits_on_outside_state`, so sufficiency
		// uses the advisory 0.70 floor while `waits_on_outside_state` keeps the 0.90 / 0.10 cuts.
		const exit: GoalOutsideWaitExit =
			waits === undefined || sufficient === undefined
				? "unasked"
				: sufficient < YES_NO_BANDS.advisory.requiredTrue.hardPass
					? "evidence_insufficient"
					: waits >= ACCEPT_AT
						? "waits_outside"
						: waits <= ACCEPT_ABSENCE_AT
							? "within_session"
							: "open";
		harnessLog.info("goal-outside-wait", "a goal requirement was judged for an outside wait", () => ({
			exit,
			waitsOnOutsideState: waits ?? null,
			evidenceSufficient: sufficient ?? null,
		}));
		noteDecisionTrace(engine, evaluation, {
			decision: `goal outside wait: ${exit}`,
			drove: exit === "unasked" ? [] : DRIVING_QUESTIONS[exit],
		});
		return exit;
	}

	private reportOutage(error: unknown): void {
		if (this.closing.signal.aborted || this.ports.isDisposed() || this.outageReported) return;
		this.outageReported = true;
		harnessLog.warn("goal-outside-wait", "a goal requirement could not be judged for an outside wait", () => ({
			error: error instanceof Error ? error.name : typeof error,
		}));
		this.ports.warn(
			interfaceText().sessions.goal.outsideWaitOutage(error instanceof Error ? error.message : String(error)),
		);
	}
}
