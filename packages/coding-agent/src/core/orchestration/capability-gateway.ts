import { resolve } from "node:path";
import type { RequestPreflightContext } from "../../kernel/loop-config.ts";
import { isPathWithinScope, safeRealpathSync } from "../../kernel/path-scope.ts";
import {
	getToolCapabilityPolicy,
	resolveCapabilityPathAccess,
	resolveToolCallCapabilities,
	resolveToolCallPathAccess,
	type ToolCallFacts,
} from "../../kernel/tool-contracts/tool-capability-policy.ts";
import { toolPathSpellings } from "../../kernel/utils/paths.ts";
import { BoundedCompletionFailureError } from "../autonomy/bounded-completion.ts";
import { extractToolPathArguments } from "../autonomy/envelope-enforcement.ts";
import { isNeverExemptReadPath } from "../autonomy/session-read-scope.ts";
import {
	ATTEMPT_USAGE_COST_FIELDS,
	addAttemptUsage,
	type BilledUsage,
	EMPTY_ATTEMPT_USAGE,
	type GatewayUsageSnapshot,
	isMeteredDelta,
	reconcileAttemptUsage,
	validateAttemptUsageSnapshot,
} from "./attempt-usage.ts";
import {
	type AttemptUsageAccounting,
	type AttemptUsageGenerationIdentity,
	projectPendingAttemptGenerationUsage,
} from "./attempt-usage-generations.ts";
import type { AttemptUsageSnapshot, ExecutionGrant, HarnessCapability, ToolCapabilityManifest } from "./contracts.ts";
import { costCeilingUsd } from "./risk-budget.ts";

export type GatewayDecisionCode =
	| "allowed"
	| "grant_expired"
	| "tool_not_granted"
	| "manifest_name_mismatch"
	| "capability_not_granted"
	| "path_argument_required"
	| "path_outside_scope"
	| "scope_denied"
	| "billing_changed"
	| "tool_call_budget_exhausted"
	| "token_budget_exhausted"
	| "cost_budget_exhausted"
	| "wall_clock_budget_exhausted";

export interface GatewayAuditRecord {
	grantId: string;
	attemptId: string;
	toolName: string;
	outcome: "allow" | "deny";
	reasonCode: GatewayDecisionCode;
	at: string;
}

export interface CapabilityGatewayOptions {
	grant: ExecutionGrant;
	cwd: string;
	/** Durable active usage carried forward when an attempt resumes in a new process. */
	initialUsage?: GatewayInitialUsage;
	now?: () => number;
	onAudit?: (record: GatewayAuditRecord) => void;
	/** Session-tree cumulative budget owner. Per-attempt grants remain independently enforced. */
	sharedBudget?: SharedCapabilityBudget;
	/**
	 * Whether the attempt's spend is metered now (`isMeteredSpend` of the model it runs on, read at each check, so a
	 * failover at its start that moves it to another model is read from the model it moved to): the grant's dollar
	 * ceilings hold it only then (`costCeilingUsd`). Absent, it is held as metered spend, which is never laxer.
	 */
	meteredSpend?: () => boolean;
	/** Per-lane process scratch directories whose spilled tool outputs this lane may read back. */
	scratchReadPaths?: readonly string[];
}

/** Provider totals are authoritative. Only a missing total defaults to the supplied detail sum. */
export type GatewayUsageDelta = Partial<BilledUsage>;
export type { GatewayUsageSnapshot };

/** Bound to one registered execution generation; reports never include foreign corrections. */
export interface GatewayUsageAccountingPort {
	readonly identity: AttemptUsageGenerationIdentity;
	readonly baseline: AttemptUsageSnapshot;
	read(): AttemptUsageAccounting;
	record(usage: AttemptUsageSnapshot, options?: { final?: boolean }): void;
}

export interface ProviderBudgetReservation {
	maxTokens: number;
	release(): void;
}

export interface SharedCapabilityBudget {
	/** Billing kind the host used to compose this generation's shared budget ports. */
	readonly admittedMetered?: boolean;
	assertBudgetAvailable(subject: string): void;
	/** All received usage for this attempt, including other generations' pending writes. */
	getAttemptUsage(): AttemptUsageSnapshot;
	recordAttemptUsage(usage: GatewayUsageSnapshot, accounting?: AttemptUsageAccounting): void;
	remainingTokens(): number | undefined;
	/** Remaining next-request context allowance, excluding this attempt's own in-flight reservation. */
	remainingContextTokens(): number | undefined;
	/**
	 * `request` is the provider request about to be dispatched (its model and materialized context). A budget that bounds
	 * spend prices it (the priced ports of `WorkerTreeBudgetCoordinator`).
	 */
	reserveProviderBudget(
		requestedMaxTokens: number,
		subject: string,
		signal?: AbortSignal,
		request?: RequestPreflightContext,
	): Promise<ProviderBudgetReservation>;
}

/** Persistable cumulative usage from a prior active segment; excludes restart downtime. */
export type GatewayInitialUsage = AttemptUsageSnapshot;

/**
 * Weight applied to prompt-cache reads when charging token budgets. Cache reads re-bill the
 * same context on every request (a worker's fixed system prompt alone is thousands of tokens),
 * so charging them at face value turns `maxTokens` into a request counter: a 9k grant died in
 * 2-3 responses while doing ~500 tokens of real work per response (field session 019fd4dc).
 * The weight mirrors the typical cache-read price ratio; money stays bounded by `maxCostUsd`.
 */
export const CACHE_READ_BUDGET_WEIGHT = 0.1;

/**
 * Tokens charged against `maxTokens` budgets: real work at face value, cache reads discounted.
 * A provider-authoritative total above the detail sum is unattributed usage and charges fully.
 */
export function budgetedTokens(usage: {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
}): number {
	const detailed = usage.inputTokens + usage.outputTokens + usage.cacheWriteTokens;
	const unattributed = Math.max(0, usage.totalTokens - detailed - usage.cacheReadTokens);
	return detailed + unattributed + Math.ceil(usage.cacheReadTokens * CACHE_READ_BUDGET_WEIGHT);
}

const BUDGET_EXHAUSTION_DECISION_CODES: ReadonlySet<GatewayDecisionCode> = new Set([
	"tool_call_budget_exhausted",
	"token_budget_exhausted",
	"cost_budget_exhausted",
	"wall_clock_budget_exhausted",
]);

export class CapabilityGatewayDeniedError extends BoundedCompletionFailureError {
	readonly reasonCode: GatewayDecisionCode;

	constructor(reasonCode: GatewayDecisionCode, message: string) {
		super(BUDGET_EXHAUSTION_DECISION_CODES.has(reasonCode) ? "budget_exhausted" : "failed", reasonCode, message);
		this.name = "CapabilityGatewayDeniedError";
		this.reasonCode = reasonCode;
	}
}

const PATH_CAPABILITIES: ReadonlySet<HarnessCapability> = new Set([
	"filesystem.read",
	"filesystem.write",
	"worktree.read",
	"worktree.mutate",
]);

const WRITE_CAPABILITIES: ReadonlySet<HarnessCapability> = new Set(["filesystem.write", "worktree.mutate"]);

function resolveRealPath(cwd: string, value: string): string | undefined {
	try {
		return safeRealpathSync(resolve(cwd, value));
	} catch {
		return undefined;
	}
}

function validatedUsageDelta(delta: GatewayUsageDelta): AttemptUsageSnapshot {
	const {
		inputTokens = 0,
		outputTokens = 0,
		cacheReadTokens = 0,
		cacheWriteTokens = 0,
		totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
		costUsd = 0,
	} = delta;
	const usage: AttemptUsageSnapshot = {
		...EMPTY_ATTEMPT_USAGE,
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalTokens,
		costUsd,
	};
	for (const field of ATTEMPT_USAGE_COST_FIELDS) {
		const value = delta[field];
		if (value !== undefined) usage[field] = value;
	}
	try {
		return validateAttemptUsageSnapshot(usage);
	} catch {
		throw new Error(
			"CapabilityGateway: usage delta must contain finite non-negative values and safe-integer token counts.",
		);
	}
}

function gatewayUsage({ activeWallClockMs, ...usage }: AttemptUsageSnapshot): GatewayUsageSnapshot {
	return { ...usage, wallClockMs: activeWallClockMs };
}

/**
 * Per-invocation enforcement for an already-compiled grant. The compiler controls what may be
 * loaded; this gateway independently rechecks authority, path scope, expiry, and cumulative budget
 * immediately before execution.
 */
export class CapabilityGateway {
	private readonly grant: ExecutionGrant;
	private readonly cwd: string;
	private readonly now: () => number;
	private readonly onAudit?: (record: GatewayAuditRecord) => void;
	private readonly sharedBudget?: SharedCapabilityBudget;
	private readonly meteredSpend: () => boolean;
	private readonly scratchReadPaths: readonly string[];
	private startedAt: number;
	/** Stored active time is the baseline at startedAt, never the running elapsed time. */
	private localUsage: AttemptUsageSnapshot;
	private stoppedAt?: number;
	private lastWallClockMs = 0;
	private usageAccounting?: GatewayUsageAccountingPort;
	private usageStarted = false;
	private dirtyUsage = false;

	constructor(options: CapabilityGatewayOptions) {
		try {
			this.localUsage = validateAttemptUsageSnapshot(options.initialUsage ?? EMPTY_ATTEMPT_USAGE);
		} catch {
			throw new Error(
				"CapabilityGateway: initial usage must contain finite non-negative values and safe-integer counts.",
			);
		}
		this.grant = options.grant;
		this.cwd = options.cwd;
		this.now = options.now ?? Date.now;
		this.onAudit = options.onAudit;
		this.sharedBudget = options.sharedBudget;
		this.meteredSpend = options.meteredSpend ?? (() => true);
		this.scratchReadPaths = options.scratchReadPaths ?? [];
		this.startedAt = this.currentTime();
		this.publishUsage();
	}

	/** Install the registered baseline before this gateway authorizes or charges any work. */
	bindUsageAccounting(port: GatewayUsageAccountingPort): void {
		if (this.usageAccounting) throw new Error("CapabilityGateway: accounting is already bound.");
		if (this.usageStarted) throw new Error("CapabilityGateway: accounting must bind before usage starts.");
		const baseline = validateAttemptUsageSnapshot(port.baseline);
		const startedAt = this.currentTime();
		this.localUsage = baseline;
		this.lastWallClockMs = baseline.activeWallClockMs;
		this.startedAt = startedAt;
		this.dirtyUsage = false;
		this.usageAccounting = port;
		this.publishUsage();
	}

	/** Persist cumulative local counters. A failed/ambiguous write can retry this exact state. */
	flushUsage(options?: { final?: boolean }): void {
		let recorded = false;
		let recordFailure: unknown;
		const final = options?.final === true || this.stoppedAt !== undefined;
		try {
			if (this.dirtyUsage || options?.final) {
				this.usageAccounting?.record(this.getLocalUsage(), final ? { final: true } : undefined);
				this.dirtyUsage = false;
			}
			recorded = true;
		} catch (error) {
			recordFailure = error;
		}
		try {
			// A pending durable receipt is still received usage: sibling admission must count it.
			this.publishUsage();
		} catch (error) {
			if (!recorded) {
				throw new AggregateError(
					[recordFailure, error],
					"Usage persistence and shared budget publication both failed.",
					{
						cause: recordFailure,
					},
				);
			}
			throw error;
		}
		if (!recorded) throw recordFailure;
	}

	/** Publish canonical plus pending usage after either direct persistence or an owned retry. */
	publishUsage(): void {
		if (!this.sharedBudget) return;
		const accounting = this.getProjectedAccounting();
		if (!accounting) {
			this.sharedBudget.recordAttemptUsage(gatewayUsage(this.getLocalUsage()));
			return;
		}
		this.sharedBudget.recordAttemptUsage(gatewayUsage(accounting.total), accounting);
	}

	/** Shutdown stops active time, but received billing facts may still be recorded afterward. */
	stopUsageClock(): void {
		if (this.stoppedAt === undefined) {
			this.stoppedAt = this.currentTime();
			this.dirtyUsage = true;
		}
	}

	async execute<T>(
		manifest: ToolCapabilityManifest,
		toolName: string,
		params: unknown,
		invoke: () => Promise<T> | T,
	): Promise<T> {
		this.authorizeToolCall(manifest, toolName, params);
		return await invoke();
	}

	/** Immediate execution authorization; validates again before charging the one admitted call. */
	authorizeToolCall(manifest: ToolCapabilityManifest, toolName: string, params: unknown, facts?: ToolCallFacts): void {
		this.checkToolCallEligibility(manifest, toolName, params, facts);
		this.assertBudgetAvailable(toolName);
		this.charge({ ...EMPTY_ATTEMPT_USAGE, toolCalls: 1 }, "tool-call count");
		this.flushUsage();
		this.audit(toolName, "allow", "allowed");
	}

	private charge(delta: AttemptUsageSnapshot, source: "tool-call count" | "usage delta"): void {
		try {
			this.localUsage = addAttemptUsage(this.localUsage, delta);
		} catch {
			throw new Error(`CapabilityGateway: ${source} would exceed safe cumulative usage bounds.`);
		}
		this.usageStarted = true;
		this.dirtyUsage ||= isMeteredDelta(delta);
	}

	/** Billing for the request being admitted, held by its receipt owner after this returns. */
	requestIsMetered(): boolean {
		const metered = this.meteredSpend();
		if (this.sharedBudget?.admittedMetered !== undefined && this.sharedBudget.admittedMetered !== metered)
			this.deny(
				"provider",
				"billing_changed",
				"Worker billing changed; restart the worker to admit the new billing and its shared budget.",
			);
		return metered;
	}

	recordUsage(delta: GatewayUsageDelta, metered = this.meteredSpend()): void {
		const usage = validatedUsageDelta(delta);
		// Legacy unsplit baselines are classified once by the durable accounting owner.
		usage.meteredCostUsd = metered ? usage.costUsd : 0;
		this.charge(usage, "usage delta");
		// The receipt owner first records its cumulative invocation baseline, then flushes. Throwing
		// from persistence inside this delta callback would let a receipt retry add the delta twice.
		if (!this.usageAccounting) this.publishUsage();
	}

	/** The linked executor records request admission before transport and its receipt before closure. */
	providerRequest(open: boolean): void {
		if (this.localUsage.providerRequestsOpened === undefined) return;
		this.charge(
			{ ...EMPTY_ATTEMPT_USAGE, ...(open ? { providerRequestsOpened: 1 } : { providerRequestsClosed: 1 }) },
			"usage delta",
		);
		this.flushUsage();
	}

	/** Enforce resumed cumulative budgets before a provider request that has no tool-call boundary. */
	assertBudgetAvailable(subject = "provider"): void {
		this.flushUsage();
		this.enforceBudget(subject);
		this.sharedBudget?.assertBudgetAvailable(subject);
	}

	async reserveProviderBudget(
		requestedMaxTokens: number,
		subject = "provider",
		signal?: AbortSignal,
		request?: RequestPreflightContext,
	): Promise<ProviderBudgetReservation> {
		if (!Number.isSafeInteger(requestedMaxTokens) || requestedMaxTokens <= 0) {
			throw new Error("CapabilityGateway: provider token reservation must be a positive safe integer.");
		}
		this.requestIsMetered();
		this.assertBudgetAvailable(subject);
		const localRemaining = this.remainingAttemptTokenBudget();
		const maxTokens = Math.min(requestedMaxTokens, localRemaining ?? requestedMaxTokens);
		if (maxTokens <= 0) {
			this.deny(subject, "token_budget_exhausted", "Token budget exhausted.");
		}
		if (this.sharedBudget) {
			const reservation = await this.sharedBudget.reserveProviderBudget(maxTokens, subject, signal, request);
			try {
				this.requestIsMetered();
			} catch (error) {
				reservation.release();
				throw error;
			}
			return reservation;
		}
		if (signal?.aborted) throw signal.reason;
		return {
			maxTokens,
			release: () => undefined,
		};
	}

	remainingAttemptTokenBudget(): number | undefined {
		const maximum = this.grant.budget.maxTokens;
		return maximum === undefined ? undefined : Math.max(0, maximum - budgetedTokens(this.getUsage()));
	}

	remainingTokenBudget(): number | undefined {
		return this.intersectRemainingTokens(this.sharedBudget?.remainingTokens());
	}

	/** A request's own reservation must not invalidate the context that preceded its admission. */
	remainingContextTokenBudget(): number | undefined {
		return this.intersectRemainingTokens(this.sharedBudget?.remainingContextTokens());
	}

	private intersectRemainingTokens(sharedRemaining: number | undefined): number | undefined {
		const localRemaining = this.remainingAttemptTokenBudget();
		if (localRemaining === undefined) return sharedRemaining;
		if (sharedRemaining === undefined) return localRemaining;
		return Math.min(localRemaining, sharedRemaining);
	}

	getUsage(): GatewayUsageSnapshot {
		const accounting = this.getProjectedAccounting();
		const local = accounting?.total ?? this.getLocalUsage();
		// A lower per-attempt grant must see the same pending receipts as the tree's wider budget.
		// This read never copies foreign generation corrections into the counters we persist.
		return gatewayUsage(
			this.sharedBudget ? reconcileAttemptUsage(local, this.sharedBudget.getAttemptUsage()) : local,
		);
	}

	private getProjectedAccounting(): AttemptUsageAccounting | undefined {
		if (!this.usageAccounting) return undefined;
		return projectPendingAttemptGenerationUsage(
			this.usageAccounting.read(),
			this.usageAccounting.identity,
			this.getLocalUsage(),
		);
	}

	private getLocalUsage(): AttemptUsageSnapshot {
		return { ...this.localUsage, activeWallClockMs: this.wallClockMsAt(this.currentTime()) };
	}

	/**
	 * Non-metering eligibility check before a caller crosses an asynchronous policy boundary. `facts` are what the tool's
	 * owner read about the target `params` name (`ToolCallFacts`); absent, the call keeps the tool's strictest requirement.
	 */
	checkToolCallEligibility(
		manifest: ToolCapabilityManifest,
		toolName: string,
		params: unknown,
		facts?: ToolCallFacts,
	): void {
		const now = this.currentTime();
		if (this.grant.expiresAt && Date.parse(this.grant.expiresAt) <= now) {
			this.deny(toolName, "grant_expired", `Execution grant '${this.grant.grantId}' expired.`);
		}
		if (!this.grant.allowedTools.includes(toolName)) {
			this.deny(toolName, "tool_not_granted", `Tool '${toolName}' is not in grant '${this.grant.grantId}'.`);
		}
		if (manifest.toolName !== toolName) {
			this.deny(toolName, "manifest_name_mismatch", `Tool '${toolName}' does not match its capability manifest.`);
		}
		if (!manifest.capabilities.every((capability) => this.grant.capabilities.includes(capability))) {
			this.deny(toolName, "capability_not_granted", `Tool '${toolName}' requires an ungranted capability.`);
		}
		const callCapabilities = getToolCapabilityPolicy(toolName)
			? resolveToolCallCapabilities(manifest.capabilities, toolName, params, facts)
			: manifest.capabilities;
		if (!callCapabilities) {
			this.deny(
				toolName,
				"capability_not_granted",
				`Tool '${toolName}' action requires a capability outside its compiled manifest.`,
			);
		}
		const canonicalPolicy = getToolCapabilityPolicy(toolName);
		const hasDeclaredPathScope = manifest.enforcements.includes("path-scope");
		const pathAccess = canonicalPolicy
			? resolveToolCallPathAccess(manifest.capabilities, toolName, params, facts)
			: hasDeclaredPathScope
				? (resolveCapabilityPathAccess(callCapabilities) ?? "none")
				: "none";
		const paths = pathAccess === "none" ? [] : extractToolPathArguments(toolName, params);
		if (
			pathAccess !== "none" &&
			(callCapabilities.some((capability) => PATH_CAPABILITIES.has(capability)) || paths.length > 0)
		) {
			const isWrite =
				pathAccess === "write" || callCapabilities.some((capability) => WRITE_CAPABILITIES.has(capability));
			const exemptReadPaths = isWrite ? [] : this.scratchReadPaths;
			const allowedPaths = isWrite
				? this.grant.writePaths
				: exemptReadPaths.length > 0
					? [...this.grant.readPaths, ...exemptReadPaths]
					: this.grant.readPaths;
			if (paths.length === 0) {
				this.deny(toolName, "path_argument_required", `Tool '${toolName}' requires an explicit path argument.`);
			}
			for (const rawPath of paths) {
				if (!this.pathAllowed(rawPath, allowedPaths, exemptReadPaths)) {
					const reasonCode = isWrite ? "scope_denied" : "path_outside_scope";
					this.deny(toolName, reasonCode, `Path '${rawPath}' is outside grant '${this.grant.grantId}'.`);
				}
			}
		}
	}

	private enforceBudget(toolName: string): void {
		const budget = this.grant.budget;
		const usage = this.getUsage();
		if (budget.maxToolCalls !== undefined && usage.toolCalls >= budget.maxToolCalls) {
			this.deny(toolName, "tool_call_budget_exhausted", "Tool-call budget exhausted.");
		}
		if (budget.maxTokens !== undefined && budgetedTokens(usage) >= budget.maxTokens) {
			this.deny(toolName, "token_budget_exhausted", "Token budget exhausted.");
		}
		const maxCostUsd = costCeilingUsd(budget, this.meteredSpend());
		if (maxCostUsd !== undefined && (usage.meteredCostUsd ?? usage.costUsd) >= maxCostUsd) {
			this.deny(toolName, "cost_budget_exhausted", "Cost budget exhausted.");
		}
		if (budget.maxWallClockMs !== undefined && usage.wallClockMs >= budget.maxWallClockMs) {
			this.deny(toolName, "wall_clock_budget_exhausted", "Wall-clock budget exhausted.");
		}
	}

	private currentTime(): number {
		const now = this.now();
		if (!Number.isFinite(now)) {
			throw new Error("CapabilityGateway: clock source must return a finite time.");
		}
		return now;
	}

	private wallClockMsAt(now: number): number {
		const elapsed = (this.stoppedAt ?? now) - this.startedAt;
		if (!Number.isFinite(elapsed)) {
			throw new Error("CapabilityGateway: active wall-clock elapsed time must be finite.");
		}
		const wallClockMs = this.localUsage.activeWallClockMs + Math.max(0, elapsed);
		if (!Number.isFinite(wallClockMs) || wallClockMs < 0) {
			throw new Error("CapabilityGateway: accumulated wall-clock usage must be finite and non-negative.");
		}
		this.lastWallClockMs = Math.max(this.lastWallClockMs, wallClockMs);
		return this.lastWallClockMs;
	}

	/** Every spelling the tool may open for `rawPath` must lie inside a grant root and outside every denied path. */
	private pathAllowed(
		rawPath: string,
		allowedPaths: readonly string[],
		exemptReadPaths: readonly string[] = [],
	): boolean {
		if (allowedPaths.length === 0) return false;
		const spellings = toolPathSpellings(rawPath, this.cwd);
		if (spellings === undefined) return false;
		const allowedRoots = allowedPaths.flatMap((allowed) => {
			const lexicalRoot = resolve(this.cwd, allowed);
			const realRoot = resolveRealPath(this.cwd, allowed);
			return realRoot ? [lexicalRoot, realRoot] : [lexicalRoot];
		});
		const exemptEntries = exemptReadPaths.map((exempt) => {
			const lexical = resolve(this.cwd, exempt);
			return { lexical, real: resolveRealPath(this.cwd, exempt) };
		});
		const deniedRoots = this.grant.deniedPaths.flatMap((denied) => {
			const root = resolveRealPath(this.cwd, denied);
			return root ? [root] : [];
		});
		return spellings.every((spelled) => {
			if (!allowedRoots.some((root) => isPathWithinScope(spelled, root))) return false;
			const target = resolveRealPath(this.cwd, spelled);
			if (!target) return false;
			const matchingExempts =
				isNeverExemptReadPath(spelled) || isNeverExemptReadPath(target)
					? []
					: exemptEntries.filter((entry) => {
							const entryRoots = entry.real ? [entry.lexical, entry.real] : [entry.lexical];
							return (
								entryRoots.some((root) => isPathWithinScope(spelled, root)) &&
								entryRoots.some((root) => isPathWithinScope(target, root))
							);
						});
			if (
				deniedRoots.some(
					(deniedRoot) =>
						isPathWithinScope(target, deniedRoot) &&
						!matchingExempts.some((entry) => isPathWithinScope(entry.real ?? entry.lexical, deniedRoot)),
				)
			) {
				return false;
			}
			return allowedRoots.some((root) => isPathWithinScope(target, root));
		});
	}

	private deny(toolName: string, reasonCode: GatewayDecisionCode, message: string): never {
		this.audit(toolName, "deny", reasonCode);
		throw new CapabilityGatewayDeniedError(reasonCode, message);
	}

	private audit(toolName: string, outcome: "allow" | "deny", reasonCode: GatewayDecisionCode): void {
		this.onAudit?.({
			grantId: this.grant.grantId,
			attemptId: this.grant.attemptId,
			toolName,
			outcome,
			reasonCode,
			at: new Date(this.currentTime()).toISOString(),
		});
	}
}
