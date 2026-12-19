import { harnessLog } from "../../kernel/harness-log.ts";
import type { SessionManager } from "../../kernel/node.ts";
import type { ArtifactStore } from "../context/context-artifacts.ts";
import type { ExtensionUIContext } from "../extensions/types.ts";
import {
	beginHumanInputRequest,
	createHumanInputRequest,
	DEFAULT_OWNER_WAIT_TIMEOUT_MS,
	formatHumanInputAnswerText,
	resolveHumanInput,
} from "../orchestration/human-input.ts";
import type { SessionImageStore } from "../storage/session-image-store.ts";
import { formatClarificationQuestion } from "../system-one/clarification.ts";
import {
	clarificationAnsweredEvent,
	clarificationRequestedEvent,
	type GoalClarificationEvent,
} from "./goal-clarification-log.ts";

export interface GoalCompletionOwnerDecisionInput {
	toolCallId: string;
	goalId: string;
	userGoal: string;
	reasons: readonly string[];
}

/**
 * A settled owner decision carries the question and the owner's reply as the objective's two
 * clarification events, in order, so the goal ledger records what the owner said: the next route and
 * every continuation read the reply from there, never from this return value.
 */
export type GoalCompletionOwnerDecision =
	| { decision: "accept_complete"; clarification: readonly GoalClarificationEvent[] }
	| { decision: "continue"; answer?: string; clarification: readonly GoalClarificationEvent[] }
	| { decision: "deferred"; followUpPath?: string };

export interface GoalCompletionOwnerDecisionDeps {
	sessionManager: SessionManager;
	ui?: Pick<ExtensionUIContext, "askQuestions">;
	isHandoff: boolean;
	requestText?: string;
	recordOwnerFollowUp?(entry: { question: string; reason: string; request: string }): string | undefined;
	/** Keeps an owner's "continue working" on a completion as a candidate lesson; never holds the decision. */
	recordLessonCandidate?(entry: {
		goalId: string;
		goal: string;
		ownerWords?: string;
		hostGaps: readonly string[];
	}): void;
	artifactStore?: ArtifactStore;
	getImageStore?: () => Pick<SessionImageStore, "retainContent"> | undefined;
	timeoutMs?: number;
}

const ACCEPT_COMPLETE = "Accept complete";
const CONTINUE_WORKING = "Continue working";

/**
 * Ask the owner to decide a completion System One could not settle (the objective-primary loop's
 * ambiguous terminal). Under a handoff, without a panel, or past the deadline the question goes to
 * the durable follow-up document and no override is granted.
 */
export async function resolveGoalCompletionOwnerDecision(
	input: GoalCompletionOwnerDecisionInput,
	deps: GoalCompletionOwnerDecisionDeps,
	signal?: AbortSignal,
): Promise<GoalCompletionOwnerDecision> {
	const reason = input.reasons.join("; ") || "System One could not verify completion.";
	const question = `System One cannot verify goal "${input.userGoal}" as complete: ${reason} What should Pi do?`;
	const defer = (deferReason: string): GoalCompletionOwnerDecision => {
		harnessLog.warn("goals", "a goal completion was deferred", { goalId: input.goalId, reason: deferReason });
		const followUpPath = deps.recordOwnerFollowUp?.({
			question,
			reason: deferReason,
			request: deps.requestText ?? input.userGoal,
		});
		return { decision: "deferred", ...(followUpPath ? { followUpPath } : {}) };
	};
	if (deps.isHandoff) {
		return defer(
			"System One could not settle the goal's completion under handoff; no completion override was granted.",
		);
	}
	if (!deps.ui) return defer("The completion decision panel was unavailable; no completion override was granted.");

	const request = createHumanInputRequest({
		source: "tool",
		toolCallId: input.toolCallId,
		toolName: "goal",
		objectiveId: input.goalId,
		category: "blocked_by_user_decision",
		questions: [
			{
				id: "goal_completion_decision",
				header: "Completion",
				question,
				options: [
					{
						label: CONTINUE_WORKING,
						description: "Keep the goal active and address System One's missing proof.",
					},
					{
						label: ACCEPT_COMPLETE,
						description: "Apply your explicit completion override and close the goal.",
					},
				],
			},
		],
		acceptsImages: false,
	});
	beginHumanInputRequest(deps.sessionManager, request);

	const resolved = await resolveHumanInput({
		sessionManager: deps.sessionManager,
		request,
		present: (presentation, options) => deps.ui!.askQuestions(presentation, options),
		artifactStore: deps.artifactStore,
		getImageStore: deps.getImageStore,
		signal,
		timeoutMs: deps.timeoutMs ?? DEFAULT_OWNER_WAIT_TIMEOUT_MS,
	});
	if (resolved.snapshot.status === "pending") {
		return defer("The owner did not answer the completion decision before its deadline.");
	}

	// Recorded only once settled: a question still open across a restart has no resume path here, and
	// a pending ledger entry would tell every later continuation never to ask it again.
	const clarification: readonly GoalClarificationEvent[] = [
		clarificationRequestedEvent({
			requestId: request.requestId,
			category: "blocked_by_user_decision",
			question: formatClarificationQuestion(request.questions),
			now: request.createdAt,
		}),
		clarificationAnsweredEvent({
			requestId: request.requestId,
			answerText: formatHumanInputAnswerText(resolved.snapshot),
			cancelled: resolved.snapshot.status === "cancelled",
			now: resolved.snapshot.updatedAt,
		}),
	];
	const answer = resolved.snapshot.answers[0];
	harnessLog.info("goals", "the owner answered a goal completion question", {
		goalId: input.goalId,
		accepted: answer?.selected.includes(ACCEPT_COMPLETE) === true,
	});
	if (answer?.selected.includes(ACCEPT_COMPLETE)) return { decision: "accept_complete", clarification };
	const answerText = answer?.custom?.trim() || answer?.selected.join(", ") || undefined;
	// The owner sent a completion back to work: a candidate lesson, with the owner's own words when they typed any.
	if (resolved.snapshot.status === "answered") {
		const ownerWords = answer?.custom?.trim();
		deps.recordLessonCandidate?.({
			goalId: input.goalId,
			goal: input.userGoal,
			...(ownerWords ? { ownerWords } : {}),
			hostGaps: input.reasons,
		});
	}
	return { decision: "continue", ...(answerText ? { answer: answerText } : {}), clarification };
}
