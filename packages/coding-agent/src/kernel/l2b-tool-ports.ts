/** Structural Layer 0 ports, pure constants, and minimal contracts replacing L2B -> L4/L5 type/constant edges without pulling outer surfaces or session facades into L0 or L2B. */

import type { Api, Model, ModelThinkingLevel } from "@caupulican/pi-ai";
import type {
	OrdinaryReportingRequirementsContract as OrdinaryReportingRequirements,
	SessionStandingContract as SessionStandingRef,
} from "./context-contracts.ts";
import type { TurnOriginRecord } from "./turn-origin-stamp.ts";

export type { OrdinaryReportingRequirements, SessionStandingRef };
export const CODEMODE_SEARCH_TOOL_NAME = "search";
export const CODEMODE_EXECUTE_TOOL_NAME = "execute";
export const CODEMODE_PROMPT_TOOL_NAMES = [CODEMODE_SEARCH_TOOL_NAME, CODEMODE_EXECUTE_TOOL_NAME] as const;
export const STABLE_SHELL_TOOL_NAME = "bash" as const;
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "run_process"]);
export const OWNER_DRAFT_RENDERING_MAX_CHARS = 2000;
export const ORDINARY_WORK_EVIDENCE_CHARS = 12_000;

export interface CodeModeSettings {
	enabled?: boolean;
	surface?: "pure" | "hybrid";
}

export interface NormalizedProfileRef {
	name: string;
	description?: string;
	model?: string;
	thinking?: ModelThinkingLevel;
	soul?: string;
	source:
		| "global-settings"
		| "project-settings"
		| "external-settings"
		| "profile-file"
		| "directory-overlay"
		| "inline"
		| "embedded"
		| "bundle";
	sourcePath?: string;
	baseDir?: string;
	resources: Readonly<
		Record<string, { readonly allow?: readonly string[]; readonly block?: readonly string[] } | undefined>
	>;
}

export interface SessionCapabilitiesRef {
	readonly ownsProcessSingletons: boolean;
	readonly ownsHostDuties: boolean;
	readonly lendsOwnerReach: boolean;
	readonly readsOwnerMemory: boolean;
	readonly ownsMemoryWrites: boolean;
	readonly ownsHistory: boolean;
	readonly ownsLearning: boolean;
	readonly curatesOwnerSkills: boolean;
	readonly reviewsSoulWrites: boolean;
	readonly writesOwnerSettings: boolean;
	readonly answersForCheckout: boolean;
	readonly managesBots: boolean;
	readonly directsWorkers: boolean;
	readonly runsProactiveReview: boolean;
	readonly runsResearchLane: boolean;
	readonly ownsWorkLifecycle: boolean;
	readonly compactsOwnContext: boolean;
	readonly holdsOwnDoubts: boolean;
	readonly asksOwnerLive: boolean;
	readonly keepsOwnerFollowUps: boolean;
	readonly liveOwnerTurns: boolean;
	readonly interactiveAuth: boolean;
	readonly routineScope: unknown;
	readonly noticeDestination: "transcript" | "owner-line" | undefined;
}

export interface WorkUnitRecord {
	readonly kind: "declared" | "enforced";
	readonly goalId?: string;
	/** The branch entry the unit started after: everything recorded after it belongs to the unit. */
	readonly startEntryId: string | null;
	readonly openedAt: number;
	/** What opened it: the goal's objective or the first mutating tool. */
	readonly reason: string;
}

export interface OwnerDecisionByRef {
	readonly channel: string;
	readonly senderDigest: string;
	readonly ref: string;
	readonly routineRef?: string;
	readonly full?: true;
	readonly eventDigest: string;
}

export interface OwnerDraftViewRef {
	readonly id: string;
	readonly classes: readonly string[];
	readonly toolName: string;
	readonly rendering: string | undefined;
	readonly purpose?: unknown;
	readonly requestEntryId?: string;
	readonly origin: TurnOriginRecord;
	readonly state: "pending" | "approved" | "released" | "denied" | "dismissed" | "expired";
	readonly preparedAt: string;
}

export interface OwnerApprovalPolicyRef {
	readonly terminalOnlyClasses: readonly string[];
}

export type OwnerDraftDecisionResultRef = OwnerDraftViewRef["state"] | "absent" | "terminal-only";

export interface OwnerDraftDecisionsRef {
	drafts(): readonly OwnerDraftViewRef[];
	approve(draftId: string, by: OwnerDecisionByRef, policy: OwnerApprovalPolicyRef): OwnerDraftDecisionResultRef;
	deny(draftId: string, by: OwnerDecisionByRef): OwnerDraftViewRef["state"] | "absent";
}

export type ExpensiveModelResolution =
	| { model: Model<Api>; ref: string; selection: "auto" | "manual"; autoReason?: string }
	| { skip: string };

export interface OrdinaryWorkCorrection {
	readonly missing: string;
	readonly next: string;
	readonly responseMode?: "answer_only";
	readonly missingReportingIds?: readonly string[];
}

export type OrdinaryReportingVerdict =
	| "fulfilled"
	| "reporting_override_unverified"
	| "reporting_unverified"
	| "reviewer_invalid_response"
	| OrdinaryWorkCorrection;
