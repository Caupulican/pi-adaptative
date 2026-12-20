/** Structural Layer 0 contracts replacing L2B -> L3 `core/orchestration/*` and `core/operator-projection/*` type/constant edges without pulling execution runtime modules into L0 or L2B. */

import type { JsonObject } from "./autonomy-contracts.ts";
import type { HarnessCapability } from "./capability-contract.ts";
import type { ResourcePointer } from "./session/agent-identity.ts";
import { VALID_THINKING_LEVELS } from "./thinking-level.ts";
import type { CapabilityEnforcementKind } from "./tool-contracts/tool-capability-policy.ts";

export { HARNESS_CAPABILITIES, type HarnessCapability } from "./capability-contract.ts";
export type { CapabilityEnforcementKind };
export const MAX_ORCHESTRATION_ATTEMPTS = 256;
export const ORCHESTRATION_THINKING_LEVELS = VALID_THINKING_LEVELS;
export type OrchestrationThinkingLevel = (typeof ORCHESTRATION_THINKING_LEVELS)[number];
export const AGENT_BINDING_STATUSES = ["registered", "active", "suspended", "resuming", "retired"] as const;
export type AgentBindingStatus = (typeof AGENT_BINDING_STATUSES)[number];

/** How a worker's model was chosen at admission (contract, inherited, owner pin, profile, or authority). */
export const WORKER_MODEL_ROUTE_SOURCES = ["contract", "inherited", "model_pin", "profile", "authority"] as const;
export type WorkerModelRouteSource = (typeof WORKER_MODEL_ROUTE_SOURCES)[number];
export const WORKER_ROLES = [
	"orchestrator",
	"planner",
	"explorer",
	"implementer",
	"operator",
	"verifier",
	"database",
] as const;
export type WorkerRole = (typeof WORKER_ROLES)[number];

export interface ToolCapabilityManifest {
	toolName: string;
	moduleSpecifier: string;
	capabilities: readonly HarnessCapability[];
	roles: readonly WorkerRole[];
	enforcements: readonly CapabilityEnforcementKind[];
	sourcePath?: string;
}

export interface OrchestrationExecutionPolicy {
	allowedExecutables: readonly string[];
	allowedEnvironmentVariables: readonly string[];
	maxOutputBytes: number;
}

export interface CapabilityDecisionRef {
	readonly capability: HarnessCapability;
	readonly outcome: "allow" | "deny";
	readonly reasonCode: string;
	readonly source: string;
}

export interface ExecutionGrantRef {
	readonly schemaVersion: 1;
	readonly grantId: string;
	readonly objectiveId: string;
	readonly taskId: string;
	readonly attemptId: string;
	readonly subjectId: string;
	readonly role: WorkerRole;
	readonly capabilities: readonly HarnessCapability[];
	readonly allowedTools: readonly string[];
	readonly resources: readonly ResourcePointer[];
	readonly readPaths: readonly string[];
	readonly writePaths: readonly string[];
	readonly deniedPaths: readonly string[];
	readonly policyVersion: string;
	readonly decisionTrace: readonly CapabilityDecisionRef[];
	readonly issuedAt: string;
	readonly expiresAt?: string;
	readonly budget: {
		readonly maxToolCalls?: number;
		readonly maxEstimatedUsd?: number;
		readonly maxMeteredCostUsd?: number;
		readonly maxWallClockMs?: number;
		readonly maxRetries?: number;
	};
}

/** Counts of host-observed delivery operations, independent of a worker's claim text. */
export interface DeliveryReceipt {
	readonly succeeded: number;
	readonly failed: number;
}

export interface VerificationReceipt {
	readonly passed: number;
	readonly failed: number;
	readonly lastPassed?: boolean | undefined;
}

export interface ClaimReceipts {
	readonly tests: VerificationReceipt;
	readonly checks?: VerificationReceipt;
	readonly commits: DeliveryReceipt;
	readonly pushes: DeliveryReceipt;
	readonly publishes: DeliveryReceipt;
	readonly filesChanged: readonly string[];
	readonly toolCalls: number;
	readonly succeededToolCalls: number;
}

/** Parent lineage that admitted work, independent of a reusable worker's immutable birth context. */
export interface WorkerReceiptAnchor {
	readonly sessionId: string;
	readonly sessionFile?: string;
	readonly leafId: string | null;
}

export interface WorkerReceiptOrigin extends WorkerReceiptAnchor {
	readonly leafId: string;
}

/** One shell-gate decision: where its answer came from (`jev` asked System One, `cache` reused an effect reading, `outage` System One could not answer), what was decided and how long the call waited. The measurement a cache or a deterministic table is judged by. */
export interface OperationGateDecisionRow {
	readonly sessionId: string;
	readonly cwd: string;
	readonly decidedAt: number;
	readonly tool: string;
	/** A digest of the canonical operation identity; the command itself is never stored. */
	readonly identityHash: string;
	readonly source: "jev" | "cache" | "outage";
	readonly action: "proceed" | "confirm" | "refuse";
	readonly notable: boolean;
	readonly finding: string;
	readonly durationMs: number;
}

/** Narrow structural port over `core/operator-projection/decision-ledger-store.ts` for L2B wiring. */
export interface DecisionLedgerPort {
	readAccountClaimPasses(sessionId: string): Record<string, number>;
	writeAccountClaimPasses(sessionId: string, fingerprint: string, passes: number, now: number): void;
	readOperationEffects(cacheKey: string, notBefore: number): Record<string, number | null> | undefined;
	writeOperationEffects(
		cacheKey: string,
		model: string,
		readings: Record<string, number | null>,
		now: number,
		sessionId?: string,
	): void;
	recordOperationGateDecision(row: OperationGateDecisionRow): void;
}

export const OBJECTIVE_STATUSES = ["active", "paused", "completed", "cancelled"] as const;
export type ObjectiveStatus = (typeof OBJECTIVE_STATUSES)[number];

/** Whether an objective takes new tasks and attempts: only an active one does. */
export function objectiveTakesNewWork(objective: { readonly status: ObjectiveStatus } | undefined): boolean {
	return objective?.status === "active";
}

export interface TaskRuntimeProjectionRef {
	readonly lastOrdinal: number;
	readonly objectives: Readonly<
		Record<
			string,
			{
				readonly goalSource?: {
					readonly createdAt: string;
					readonly lastCorrection?: { readonly ownerEntryId: string };
				};
				readonly objective: {
					readonly title: string;
					readonly description: string;
					readonly status: ObjectiveStatus;
					readonly acceptanceCriteria: readonly {
						readonly id: string;
						readonly description: string;
						readonly required: boolean;
					}[];
					readonly constraints: readonly string[];
				};
				readonly taskIds: readonly string[];
				readonly evidence: readonly {
					readonly evidenceId: string;
					readonly criterionId?: string;
					readonly kind: "observation" | "command" | "test" | "review" | "external";
					readonly summary: string;
					readonly artifactIds: readonly string[];
					readonly trusted: boolean;
					readonly createdAt: string;
					readonly metadata?: JsonObject;
				}[];
			}
		>
	>;
	readonly tasks: Readonly<Record<string, unknown>>;
	readonly attempts: Readonly<Record<string, unknown>>;
	readonly plans: Readonly<Record<string, unknown>>;
}
