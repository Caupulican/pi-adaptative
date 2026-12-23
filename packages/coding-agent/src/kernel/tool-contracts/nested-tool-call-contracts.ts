/**
 * Pure Layer 0 contracts for tool calls made from inside another admitted tool call.
 * Zero imports from outer layers; runtime execution stays in `core/tools/nested-tool-call.ts`.
 */
import type { ImageContent } from "@caupulican/pi-ai";
import type { AgentTool, AgentToolResult, ExecutionContext, ExecutionPathAuthority } from "../index.ts";
import type { VerificationRecord } from "../verification-obligations.ts";

/**
 * What a sub-call is made for, named to the operator when the call is held: the check a watch would make, by the watch
 * (its routine id) and the call that arms it.
 */
export interface NestedCallPurpose {
	readonly kind: "watch_check";
	readonly watchId: string;
	readonly parentToolName: string;
}

/** An identifier a purpose names (a routine id, a tool name): letters, digits, `_`, `.` and `-`, as both are made. */
const PURPOSE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** A stored purpose a reader may name to the owner: a malformed one is not read. */
export function isNestedCallPurpose(value: unknown): value is NestedCallPurpose {
	if (typeof value !== "object" || value === null) return false;
	const watchId: unknown = Reflect.get(value, "watchId");
	const parentToolName: unknown = Reflect.get(value, "parentToolName");
	return (
		Reflect.get(value, "kind") === "watch_check" &&
		typeof watchId === "string" &&
		PURPOSE_IDENTIFIER.test(watchId) &&
		typeof parentToolName === "string" &&
		PURPOSE_IDENTIFIER.test(parentToolName)
	);
}

/** One sub-call a carrying tool asks its surface to admit. */
export interface NestedCall {
	/** Unique within the parent call (`<parent id>#<n>`). */
	readonly id: string;
	readonly toolName: string;
	/** Arguments already validated against the tool's own schema. */
	readonly args: Record<string, unknown>;
	/** The sub-call's own binding, as its tool acquired it. */
	readonly executionContext?: ExecutionContext;
	readonly pathAuthority?: ExecutionPathAuthority;
	/** What the parent makes this call for, when the operator would not tell it from the call alone. */
	readonly purpose?: NestedCallPurpose;
}

/** An admitted sub-call: start it right before its body, finish it with the body's result. */
export interface NestedCallAdmission {
	readonly kind: "admitted";
	/** Runs the hooks the surface registered for the start of the body. A policy refusal throws. */
	start(): void;
	/**
	 * Closes the call after its body returned or threw: the surface's result hooks and terminal records run, then its
	 * cleanups. Returns the policy-finalized content, details and error flag.
	 */
	finish(
		result: AgentToolResult<unknown>,
		isError: boolean,
		signal?: AbortSignal,
	): Promise<{ content: AgentToolResult<unknown>["content"]; details?: unknown; isError: boolean }>;
	/** Drops an admitted call whose body never started. */
	abandon(): void;
	/**
	 * Closes an admitted call its parent uses in place of running it (a watch arms the check it admitted): what the
	 * admission spent stays spent, as at a start (an owner approval it claimed is recorded as used), then its cleanups run.
	 * A policy refusal throws.
	 */
	consume(): void;
}

export interface NestedCallRefusal {
	readonly kind: "refused";
	/** What stopped the call, as a standalone call's refusal reads it (bounded where its gate bounds it). */
	readonly reason: string;
	/** The gate's next action, apart from the reason (a held call's draft and how it is released). */
	readonly correction?: string;
}

/**
 * The surface's admission of one sub-call of an admitted parent call, through the same checks a standalone call of
 * `call.toolName` faces. A surface with no admission to give refuses; it never admits by default.
 */
export type NestedCallAdmitter = (
	parentToolCallId: string,
	call: NestedCall,
	signal?: AbortSignal,
) => Promise<NestedCallAdmission | NestedCallRefusal>;

export interface NestedCallHost {
	/**
	 * The executor this surface registers under `name` (credential guard, scope envelopes, verification and
	 * directory binding included), or undefined when the surface withholds that tool.
	 */
	resolveTool(name: string): AgentTool | undefined;
	admit: NestedCallAdmitter;
}

export type NestedCallStatus = "ok" | "error" | "refused";

export interface NestedOutputEvidence<TProducer = unknown> {
	/** Host result before the reporting hook; not projected to the script. */
	verifiedCheck?: boolean;
	/** Host-verified record captured before result hooks; dropped if a hook mutates it. */
	piVerification?: VerificationRecord;
	/** Bounded, secret-redacted output excerpt for shell/script inner calls. */
	outputExcerpt?: string;
	producer?: TProducer;
	data?: Record<string, unknown>;
	readContinuation?: string;
	readSourceLines?: { first: number; count: number };
	completeReadRangeFooter?: { start: number; end: number };
}

export interface NestedCallOutcome<TProducer = unknown> extends NestedOutputEvidence<TProducer> {
	status: NestedCallStatus;
	/** Physical body outcome before result hooks adjust the model-visible status. */
	bodySucceeded?: boolean;
	/** Set when cancellation hit the call or its admission/hooks via the supplied AbortSignal. */
	abortedReason?: string;
	/** Bounded, policy-finalized image blocks returned by the nested tool call. */
	images?: readonly ImageContent[];
	/** The tool's text; a refusal or a thrown failure reads `refused: <reason>` / `error: <message>`. */
	text: string;
	/** The bare reason of a refusal or a thrown failure. */
	reason?: string;
	/** True when an inner tool requested immediate turn termination (e.g. `self_compact` handoff). */
	readonly terminate?: boolean;
	/** Handoff disposition requested by an inner tool alongside `terminate`. */
	readonly handoff?: "resume_after_idle";
}

/** A sub-call that is admitted and waiting to run, or one already settled. */
export type StartedNestedCall<TProducer = unknown> =
	| {
			readonly args: Readonly<Record<string, unknown>>;
			readonly cwd?: string;
			readonly isMutation: boolean;
			readonly isReadOnly: boolean;
			readonly parallelDispatch?: boolean;
			readonly mutationTarget?: string;
			run: () => Promise<NestedCallOutcome<TProducer>>;
			/** Release the pre-acquired admission and binding if `run()` will never execute. */
			abandon: () => void;
	  }
	| { settled: NestedCallOutcome<TProducer> };
