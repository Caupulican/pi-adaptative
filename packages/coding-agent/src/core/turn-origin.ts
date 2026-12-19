/**
 * L4 registration shim for the L0 turn-origin authority model (`kernel/turn-origin.ts`).
 *
 * Registers the host-reserved custom types, tool names, and custom-message classification table
 * lazily from the constants their producers export so import order cannot leave one unset.
 */

import { HARNESS_NOTICE_CUSTOM_TYPE } from "../kernel/harness-notice-contracts.ts";
import {
	GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE,
	TASK_STEPS_CONTEXT_CUSTOM_TYPE,
} from "../kernel/session/parent-input-custom-types.ts";
import {
	PARENT_INPUT_CONSUMED_CUSTOM_TYPE,
	PARENT_INPUT_SETTLED_CUSTOM_TYPE,
	PARENT_INPUT_SKIPPED_CUSTOM_TYPE,
	PARENT_INPUT_WAKE_CUSTOM_TYPE,
	PARENT_INPUT_WAKE_REQUEST_CUSTOM_TYPE,
	PARENT_NOTE_REQUEST_CUSTOM_TYPE,
} from "../kernel/session/parent-input-ledger.ts";
import {
	COMPACTION_PREPARED_CUSTOM_TYPE,
	GOAL_OWNER_CORRECTION_CUSTOM_TYPE,
	QUEUED_INPUT_CUSTOM_TYPE,
} from "../kernel/session/session-entries.ts";
import { WORKER_PROJECT_ENROLLMENT_CUSTOM_TYPE } from "../kernel/session/worker-project-enrollment.ts";
import {
	KERNEL_PLANNER_CUSTOM_TYPES,
	registerTurnOriginHostClassification,
	type TurnOriginHostClassification,
} from "../kernel/turn-origin.ts";
import { VERIFICATION_DISMISSAL_CUSTOM_TYPE } from "../kernel/verification-obligations.ts";
import { TASK_AUTOMATION_CONTEXT_CUSTOM_TYPE } from "./automation/task-automation-runtime-adapter.ts";
import { EDGE_GRANT_CUSTOM_TYPE, EDGE_REVOKE_CUSTOM_TYPE } from "./autonomy/edge-policy.ts";
import { LANE_RECORD_CUSTOM_TYPE } from "./autonomy/session-lane-record.ts";
import { BOT_RUNTIME_BINDINGS_CUSTOM_TYPE } from "./bots/bot-runtime-bindings.ts";
import { OWNER_CHANNEL_REVOCATION_TYPE } from "./channels/owner-channel-types.ts";
import { RETENTION_AUDIT_CUSTOM_TYPE } from "./compaction/evidence-retention-projection.ts";
import {
	SELF_COMPACTION_ABANDONED_CUSTOM_TYPE,
	SELF_COMPACTION_GUIDANCE_CUSTOM_TYPE,
	SELF_COMPACTION_HANDOFF_CUSTOM_TYPE,
	SELF_COMPACTION_OWNER_REQUEST_CUSTOM_TYPE,
	SELF_COMPACTION_RELEASED_CUSTOM_TYPE,
	SELF_COMPACTION_REQUEST_CUSTOM_TYPE,
} from "./compaction/self-compaction.ts";
import { CONTEXT_VISIBILITY_PROJECTION_CUSTOM_TYPE } from "./context/context-prompt-enforcement.ts";
import { PATH_ALIAS_LEGEND_CUSTOM_TYPE } from "./context/path-alias-table.ts";
import { SESSION_SKILL_POLICY_CUSTOM_TYPE } from "./context/session-skill-policy.ts";
import { USAGE_RECEIPT_CUSTOM_TYPE } from "./cost/usage-receipt.ts";
import { SEMANTIC_USAGE_CUSTOM_TYPE, SPAWNED_USAGE_CUSTOM_TYPE } from "./cost/usage-records.ts";
import { LEADER_OUTCOME_CUSTOM_TYPE, LEADER_QUESTION_CUSTOM_TYPE } from "./delegation/leader-controller.ts";
import { WORKER_CLAIM_CUSTOM_TYPE } from "./delegation/session-worker-claim.ts";
import {
	WORKER_ATTEMPT_USAGE_BOUNDARY_CUSTOM_TYPE,
	WORKER_CHANGED_FILE_CUSTOM_TYPE,
} from "./delegation/worker-conversation-store.ts";
import { WORKER_RECEIPT_ORIGIN_CUSTOM_TYPE } from "./delegation/worker-receipt-origin.ts";
import { HOST_EVENT_CUSTOM_TYPE } from "./events/host-event-delivery.ts";
import {
	BACKGROUND_TOOL_TASK_CUSTOM_TYPE,
	BACKGROUND_TOOL_TASK_DELIVERY_CUSTOM_TYPE,
} from "./execution/background-tool-task-idempotency.ts";
import { ACTIVE_GOAL_CONTEXT_CUSTOM_TYPE } from "./goals/compact-goal-context.ts";
import { GOAL_STATE_CUSTOM_TYPE } from "./goals/session-goal-state.ts";
import { HOST_TURN_CUSTOM_TYPES } from "./host-turn-reasoning.ts";
import { LEARNING_AUDIT_CUSTOM_TYPE } from "./learning/learning-audit.ts";
import { OWNER_EVIDENCE_CUSTOM_TYPE } from "./learning/owner-evidence-ledger.ts";
import { CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE } from "./memory/continuous-chat-ingest.ts";
import {
	CONTINUOUS_CHAT_STATE_CUSTOM_TYPE,
	CONTINUOUS_CHAT_VIEW_CUSTOM_TYPE,
} from "./memory/continuous-chat-projection.ts";
import { KNOWLEDGE_CONTEXT_CUSTOM_TYPE } from "./memory/knowledge-projection.ts";
import { TRANSCRIPT_FRONTIER_CUSTOM_TYPE } from "./memory/transcript-memory-contracts.ts";
import { MEMORY_EVIDENCE_CUSTOM_TYPE } from "./memory-controller.ts";
import { MODEL_POOL_POLICY_CUSTOM_TYPE } from "./model-router/owner-model-policy.ts";
import { SIDE_TRIP_CONTEXT_CUSTOM_TYPE } from "./model-router/side-trip-brief.ts";
import { OUTWARD_DRAFT_CUSTOM_TYPE, OUTWARD_DRAFT_STATE_CUSTOM_TYPE } from "./orchestration/agent-session-edge.ts";
import { HUMAN_INPUT_CUSTOM_TYPE, HUMAN_INPUT_WORKER_RESPONSE_CUSTOM_TYPE } from "./orchestration/human-input.ts";
import { ORDINARY_WORK_CONTINUATION_TYPE } from "./orchestration/ordinary-work-policy.ts";
import { SESSION_TASK_PROFILE_CUSTOM_TYPE } from "./orchestration/session-task-profile-store.ts";
import { WORK_UNIT_CUSTOM_TYPE, WORKER_RECEIPTS_CUSTOM_TYPE } from "./orchestration/work-units.ts";
import { OWNER_RETURN_BRIEF_CUSTOM_TYPE } from "./owner-decisions/return-brief.ts";
import { PIPELINE_RUN_CUSTOM_TYPE } from "./pipelines/types.ts";
import { ACT_AHEAD_CUSTOM_TYPE } from "./proactivity/act-ahead-record.ts";
import { WORKER_INITIATIVE_START } from "./proactivity/active-work-proactivity.ts";
import { PROACTIVITY_FEEDBACK_CUSTOM_TYPE } from "./proactivity/proactivity-feedback.ts";
import { PROACTIVE_NOTE_CUSTOM_TYPE, PROACTIVITY_REVIEW_START_CUSTOM_TYPE } from "./proactivity/proactivity-review.ts";
import {
	BACKGROUND_WORKER_COMPLETION_CUSTOM_TYPE,
	PLAN_UPDATE_CUSTOM_TYPE,
	PROOF_SHEET_TOOL_NAMES,
} from "./proof/proof-sheet.ts";
import {
	ACTIVE_SKILL_CONTEXT_CUSTOM_TYPE,
	ACTIVE_SKILL_EXCLUSIONS_CUSTOM_TYPE,
	ACTIVE_SKILL_RECORD_KIND_PREFIX,
	AUTHORITY_CONTEXT_CUSTOM_TYPE,
	DISCOVERED_SKILL_RECORD_KIND_PREFIX,
} from "./provider-request-context-controller.ts";
import { CONVERSATION_TALKER_CUSTOM_TYPE, REPLY_ROUTE_CUSTOM_TYPE } from "./reply-route.ts";
import {
	ROUTINE_COMPLETION_TYPE,
	ROUTINE_INTAKE_NOTICE_TYPE,
	ROUTINE_SESSION_PROMPT_TYPE,
} from "./routines/routine-parent-input.ts";
import { SESSION_SYSTEM_PROMPT_CUSTOM_TYPE } from "./session-system-prompt-override.ts";
import { WORK_EVIDENCE_CUSTOM_TYPE } from "./system-one/session-work-diff.ts";
import { VERIFICATION_OBLIGATIONS_CUSTOM_TYPE } from "./system-one/verification-obligations.ts";
import { TASK_DIRECTORY_STATE_CUSTOM_TYPE } from "./tasks/session-task-directory-store.ts";
import { TASK_STEPS_STATE_CUSTOM_TYPE } from "./tasks/session-task-state.ts";
import { TASK_DIRECTORY_CONTEXT_CUSTOM_TYPE } from "./tasks/task-directory-context.ts";
import { OPTIONAL_TOOL_INTENT_CUSTOM_TYPE } from "./tool-applicability-gate.ts";
import { WATCH_AUTO_ARM_CUSTOM_TYPE } from "./watches/watch-auto-arm.ts";

/**
 * The custom types the host writes itself and a reader trusts for a decision. Built from the constants their
 * producers export, never retyped, and on first use so the import order of those producers cannot leave one unset.
 */
function buildHostClassification(): TurnOriginHostClassification {
	return {
		hostEventCustomType: HOST_EVENT_CUSTOM_TYPE,
		harnessCustomTypes: new Set<string>([
			ORDINARY_WORK_CONTINUATION_TYPE,
			HARNESS_NOTICE_CUSTOM_TYPE,
			WATCH_AUTO_ARM_CUSTOM_TYPE,
		]),
		routineCompletionCustomType: ROUTINE_COMPLETION_TYPE,
		routineCustomTypes: new Set<string>([ROUTINE_SESSION_PROMPT_TYPE, ROUTINE_INTAKE_NOTICE_TYPE]),
		proactiveNoteCustomType: PROACTIVE_NOTE_CUSTOM_TYPE,
		humanInputWorkerResponseCustomType: HUMAN_INPUT_WORKER_RESPONSE_CUSTOM_TYPE,
		planUpdateCustomType: PLAN_UPDATE_CUSTOM_TYPE,
		hostTurnCustomTypes: new Set<string>(HOST_TURN_CUSTOM_TYPES),
		reservedCustomTypes: new Set<string>([
			...HOST_TURN_CUSTOM_TYPES,
			...KERNEL_PLANNER_CUSTOM_TYPES,
			ORDINARY_WORK_CONTINUATION_TYPE,
			BACKGROUND_WORKER_COMPLETION_CUSTOM_TYPE,
			PLAN_UPDATE_CUSTOM_TYPE,
			HOST_EVENT_CUSTOM_TYPE,
			HARNESS_NOTICE_CUSTOM_TYPE,
			WATCH_AUTO_ARM_CUSTOM_TYPE,
			PROACTIVE_NOTE_CUSTOM_TYPE,
			PROACTIVITY_REVIEW_START_CUSTOM_TYPE,
			WORKER_INITIATIVE_START,
			PROACTIVITY_FEEDBACK_CUSTOM_TYPE,
			ACT_AHEAD_CUSTOM_TYPE,
			GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE,
			HUMAN_INPUT_CUSTOM_TYPE,
			HUMAN_INPUT_WORKER_RESPONSE_CUSTOM_TYPE,
			ROUTINE_COMPLETION_TYPE,
			ROUTINE_SESSION_PROMPT_TYPE,
			ROUTINE_INTAKE_NOTICE_TYPE,
			OPTIONAL_TOOL_INTENT_CUSTOM_TYPE,
			QUEUED_INPUT_CUSTOM_TYPE,
			VERIFICATION_OBLIGATIONS_CUSTOM_TYPE,
			VERIFICATION_DISMISSAL_CUSTOM_TYPE,
			OWNER_EVIDENCE_CUSTOM_TYPE,
			EDGE_GRANT_CUSTOM_TYPE,
			EDGE_REVOKE_CUSTOM_TYPE,
			OUTWARD_DRAFT_CUSTOM_TYPE,
			OUTWARD_DRAFT_STATE_CUSTOM_TYPE,
			REPLY_ROUTE_CUSTOM_TYPE,
			CONVERSATION_TALKER_CUSTOM_TYPE,
			BOT_RUNTIME_BINDINGS_CUSTOM_TYPE,
			MODEL_POOL_POLICY_CUSTOM_TYPE,
			SESSION_SKILL_POLICY_CUSTOM_TYPE,
			SESSION_SYSTEM_PROMPT_CUSTOM_TYPE,
			AUTHORITY_CONTEXT_CUSTOM_TYPE,
			WORKER_PROJECT_ENROLLMENT_CUSTOM_TYPE,
			PARENT_INPUT_SETTLED_CUSTOM_TYPE,
			PARENT_INPUT_CONSUMED_CUSTOM_TYPE,
			PARENT_INPUT_WAKE_CUSTOM_TYPE,
			PARENT_INPUT_WAKE_REQUEST_CUSTOM_TYPE,
			PARENT_INPUT_SKIPPED_CUSTOM_TYPE,
			PARENT_NOTE_REQUEST_CUSTOM_TYPE,
			GOAL_STATE_CUSTOM_TYPE,
			GOAL_OWNER_CORRECTION_CUSTOM_TYPE,
			WORKER_RECEIPTS_CUSTOM_TYPE,
			WORKER_RECEIPT_ORIGIN_CUSTOM_TYPE,
			WORKER_CHANGED_FILE_CUSTOM_TYPE,
			WORKER_CLAIM_CUSTOM_TYPE,
			WORKER_ATTEMPT_USAGE_BOUNDARY_CUSTOM_TYPE,
			WORK_UNIT_CUSTOM_TYPE,
			WORK_EVIDENCE_CUSTOM_TYPE,
			LANE_RECORD_CUSTOM_TYPE,
			LEADER_OUTCOME_CUSTOM_TYPE,
			LEADER_QUESTION_CUSTOM_TYPE,
			BACKGROUND_TOOL_TASK_CUSTOM_TYPE,
			BACKGROUND_TOOL_TASK_DELIVERY_CUSTOM_TYPE,
			CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE,
			TASK_STEPS_STATE_CUSTOM_TYPE,
			TASK_DIRECTORY_STATE_CUSTOM_TYPE,
			SESSION_TASK_PROFILE_CUSTOM_TYPE,
			PIPELINE_RUN_CUSTOM_TYPE,
			SPAWNED_USAGE_CUSTOM_TYPE,
			SEMANTIC_USAGE_CUSTOM_TYPE,
			USAGE_RECEIPT_CUSTOM_TYPE,
			COMPACTION_PREPARED_CUSTOM_TYPE,
			RETENTION_AUDIT_CUSTOM_TYPE,
			SELF_COMPACTION_GUIDANCE_CUSTOM_TYPE,
			SELF_COMPACTION_REQUEST_CUSTOM_TYPE,
			SELF_COMPACTION_HANDOFF_CUSTOM_TYPE,
			SELF_COMPACTION_ABANDONED_CUSTOM_TYPE,
			SELF_COMPACTION_OWNER_REQUEST_CUSTOM_TYPE,
			SELF_COMPACTION_RELEASED_CUSTOM_TYPE,
			LEARNING_AUDIT_CUSTOM_TYPE,
			KNOWLEDGE_CONTEXT_CUSTOM_TYPE,
			CONTINUOUS_CHAT_VIEW_CUSTOM_TYPE,
			CONTINUOUS_CHAT_STATE_CUSTOM_TYPE,
			TRANSCRIPT_FRONTIER_CUSTOM_TYPE,
			MEMORY_EVIDENCE_CUSTOM_TYPE,
			ACTIVE_SKILL_CONTEXT_CUSTOM_TYPE,
			ACTIVE_SKILL_EXCLUSIONS_CUSTOM_TYPE,
			ACTIVE_GOAL_CONTEXT_CUSTOM_TYPE,
			TASK_STEPS_CONTEXT_CUSTOM_TYPE,
			TASK_DIRECTORY_CONTEXT_CUSTOM_TYPE,
			TASK_AUTOMATION_CONTEXT_CUSTOM_TYPE,
			SIDE_TRIP_CONTEXT_CUSTOM_TYPE,
			PATH_ALIAS_LEGEND_CUSTOM_TYPE,
			CONTEXT_VISIBILITY_PROJECTION_CUSTOM_TYPE,
			OWNER_RETURN_BRIEF_CUSTOM_TYPE,
			OWNER_CHANNEL_REVOCATION_TYPE,
		]),
		reservedCustomTypePrefixes: [ACTIVE_SKILL_RECORD_KIND_PREFIX, DISCOVERED_SKILL_RECORD_KIND_PREFIX],
		reservedToolNames: PROOF_SHEET_TOOL_NAMES,
	};
}

registerTurnOriginHostClassification(buildHostClassification);

export * from "../kernel/turn-origin.ts";
