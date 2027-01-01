/**
 * Worktree-sync git engine: every git-touching operation of the subsystem, built on one injected
 * `exec` seam (the `improvement-loop.ts` pattern) so each function is unit-testable with a
 * scripted exec fake and integration-testable against real git.
 *
 * Doctrine (see docs/worktree-sync.md):
 * - Git is the single source of truth. Freshness ("is current main an ancestor of the lane
 *   tip?"), dirtiness, ahead/behind, and rebase-in-progress are RE-DERIVED per call -- the JSON
 *   store (`store.ts`) contributes identity/binding only and is rebuildable via {@link reconcile}.
 * - Policy refusals are RETURNED as tagged codes (`codes.ts`), never thrown; git's own stderr
 *   rides along as evidence, never as a branch condition.
 * - Nothing here deletes user work silently: releasing a lane with unlanded commits or dirty
 *   files requires the explicit discard confirmation, and reconcile only marks orphans.
 */

import { existsSync, readFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { harnessLog } from "../../kernel/harness-log.ts";
import { judgeOwner } from "../../kernel/reliability/owner-identity.ts";
import { withFileLock } from "../util/atomic-file.ts";
import { type ExecResult, execCommand, withoutInheritedGitLocation } from "../util/exec.ts";
import {
	type AbortSyncResult,
	type BindLaneWorkerResult,
	type ConflictWorklist,
	type ConflictWorklistFile,
	type ContinueSyncResult,
	type CreateLaneResult,
	EPOCH_CHANGED_PATHS_CAP,
	LANE_BRANCH_PREFIX,
	type LandingTransaction,
	type LandResult,
	type LaneFacts,
	type LaneRegistration,
	type LaneStatusEntry,
	type ReconcileResult,
	type ReleaseLaneResult,
	type SyncLaneResult,
	type SyncStatusResult,
	type WorktreeSyncEngineOptions,
	type WorktreeSyncPolicy,
	type WorktreeSyncRefusal,
} from "./codes.ts";
import {
	commitFromOutput,
	completeGitOutput,
	fullCommitSha,
	gitError,
	overlappingPaths,
	parseChangedPaths,
	parseWorktreeStatus,
	parseWorktrees,
	type WorktreeListEntry,
} from "./git-evidence.ts";
import { WORKTREE_LANE_KEY_PATTERN } from "./lane-binding.ts";
import { type BindLaneWorkerArgs, bindRegisteredLaneWorker, laneOwner, ownerConflicts } from "./lane-ownership.ts";

export type { BindLaneWorkerArgs } from "./lane-ownership.ts";

import {
	acquireIntegrationLock,
	appendAuditEvent,
	clearLandingTransaction,
	listLanes,
	type OwnerJudgementOptions,
	processOwnerFor,
	readEpoch,
	readLandingTransaction,
	readLane,
	readLockHolder,
	releaseIntegrationLock,
	repoSlug,
	type SyncStorePaths,
	type SyncStoreWriteOptions,
	syncStorePaths,
	writeEpoch,
	writeLandingTransaction,
	writeLane,
} from "./store.ts";
import { unlinkWorkerDependencies, workerDependencyReceipt } from "./worker-dependency-links.ts";
import { WorkerDependencyChanges } from "./worker-dependency-snapshot.ts";
export type WorktreeSyncExec = (
	command: string,
	args: string[],
	options: { cwd: string; timeout?: number; signal?: AbortSignal; maxBuffer?: number; env?: NodeJS.ProcessEnv },
) => Promise<ExecResult>;

export type { WorktreeSyncEngineOptions } from "./codes.ts";

/**
 * `host` and `observe` are the lane- and lock-owner judgement's injection seams (`judgeOwner`): deterministic hosts
 * supply their own host identity and same-host pid probe; foreign-host owners never reach the probe. Defaults: this
 * host and the OS probe.
 */
export interface WorktreeSyncEngineDeps extends OwnerJudgementOptions {
	exec: WorktreeSyncExec;
	/** Session cwd -- any directory inside the repo (hub checkout or a lane worktree). */
	cwd: string;
	/** Base for lane checkouts (`agent-paths.worktreesDir(agentDir)`); engine appends `<repo-slug>/<laneKey>`. */
	worktreesBaseDir: string;
	options: WorktreeSyncEngineOptions;
	signal?: AbortSignal;
	now?: () => string;
	/** The pid recorded as lane and lock owner ({@link processOwnerFor}). Default: this process. */
	pid?: number;
	sessionId?: string;
	/** Injectable fs probe for deterministic tests. Default: `existsSync`. */
	fileExists?: (path: string) => boolean;
	/** Injectable file reader (conflict-marker scan, rebase progress). Default: `readFileSync`,
	 * returning undefined on any read error. */
	readFile?: (path: string) => string | undefined;
	/** Clock and transient classifier of the store's record replacements. Default: system time, win32-only retry. */
	atomicWrite?: SyncStoreWriteOptions;
}
interface RepoIdentity {
	topLevel: string;
	gitCommonDir: string;
	mainBranch: string;
	mainSha: string;
	paths: SyncStorePaths;
}
export interface RepoContext extends RepoIdentity {
	/** The engine's {@link WorktreeSyncEngineDeps.atomicWrite}, carried to every store record write it makes. */
	write: SyncStoreWriteOptions;
	slug: string;
	/** Checkout where the main branch is checked out (the hub); undefined when main is not checked out. */
	hubPath?: string;
	worktrees: WorktreeListEntry[];
}
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 1024 * 1024;
/**
 * Production exec: `exec.ts`'s bounded `execCommand` (rolling-tail output, timeout, abort). Every
 * call -- engine, tool-layer `execInLane`, lane-gate diff -- resolves its repository from its own
 * `cwd`, so the inherited git location (`GIT_DIR`, `GIT_INDEX_FILE`, ...) is stripped at this one
 * seam instead of at each call site: an exported hook location would otherwise point git at the wrong repo.
 */
export function createDefaultWorktreeSyncExec(): WorktreeSyncExec {
	return (command, args, options) =>
		execCommand(command, args, options.cwd, {
			timeout: options.timeout,
			signal: options.signal,
			maxBuffer: options.maxBuffer,
			env: withoutInheritedGitLocation(options.env ?? process.env),
		});
}
export function runGit(deps: WorktreeSyncEngineDeps, cwd: string, args: string[]): Promise<ExecResult> {
	const rebase = args[0] === "rebase";
	const env = withoutInheritedGitLocation();
	if (rebase) Object.assign(env, { GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" });
	return deps.exec("git", rebase ? [...CONFLICT_SUBSTRATE_CONFIG, ...args] : args, {
		cwd,
		timeout: GIT_TIMEOUT_MS,
		signal: deps.signal,
		maxBuffer: GIT_MAX_BUFFER,
		env,
	});
}
function nowIso(deps: WorktreeSyncEngineDeps): string {
	return (deps.now ?? (() => new Date().toISOString()))();
}
function fileExists(deps: WorktreeSyncEngineDeps, path: string): boolean {
	return (deps.fileExists ?? existsSync)(path);
}
export function laneBranch(laneKey: string): string {
	return `${LANE_BRANCH_PREFIX}${laneKey}`;
}
async function listWorktrees(
	deps: WorktreeSyncEngineDeps,
	cwd: string,
): Promise<WorktreeListEntry[] | WorktreeSyncRefusal<"git_error">> {
	const result = await runGit(deps, cwd, ["worktree", "list", "--porcelain"]);
	return parseWorktrees(result);
}
export async function revParseBranch(
	deps: WorktreeSyncEngineDeps,
	cwd: string,
	branch: string,
): Promise<string | undefined | WorktreeSyncRefusal<"git_error">> {
	const result = await runGit(deps, cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
	if (result.code === 1 && completeGitOutput(result) && !result.stdout && !result.stderr) return undefined;
	return commitFromOutput(result);
}

export async function isAncestor(deps: WorktreeSyncEngineDeps, cwd: string, ancestor: string, descendant: string) {
	const result = await runGit(deps, cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
	if (!completeGitOutput(result) || (result.code !== 0 && result.code !== 1) || result.stdout)
		return gitError("could not verify git ancestry", result);
	return result.code === 0;
}
export async function resolveRepoIdentity(deps: WorktreeSyncEngineDeps): Promise<RepoIdentity | RepoContextRefusal> {
	const roots = await runGit(deps, deps.cwd, [
		"rev-parse",
		"--path-format=absolute",
		"--show-toplevel",
		"--git-common-dir",
	]);
	if (!completeGitOutput(roots)) return gitError("could not read complete repository roots", roots);
	if (roots.code !== 0) {
		return {
			code: "not_a_git_repo",
			message: `worktree-sync requires a git repository; ${deps.cwd} is not inside one`,
			gitStderr: roots.stderr.trim().slice(0, 1000),
		};
	}
	const [topLevel, gitCommonDir, extra] = roots.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
	if (!topLevel || !gitCommonDir || !isAbsolute(topLevel) || !isAbsolute(gitCommonDir) || extra !== undefined) {
		return gitError("git rev-parse returned no toplevel/common-dir", roots);
	}
	// D13: explicit resolution order -- override, `main`, `master`. Never guess further.
	const candidates = deps.options.mainBranchOverride ? [deps.options.mainBranchOverride] : ["main", "master"];
	let mainBranch: string | undefined;
	let mainSha: string | undefined;
	for (const candidate of candidates) {
		const sha = await revParseBranch(deps, topLevel, candidate);
		if (typeof sha === "object") return sha;
		if (sha) {
			mainBranch = candidate;
			mainSha = sha;
			break;
		}
	}
	if (!mainBranch || !mainSha) {
		return {
			code: "default_branch_unresolved",
			message: deps.options.mainBranchOverride
				? `configured main branch '${deps.options.mainBranchOverride}' does not exist locally`
				: "no local 'main' or 'master' branch; set the worktree-sync main branch explicitly",
		};
	}
	return { topLevel, gitCommonDir, mainBranch, mainSha, paths: syncStorePaths(gitCommonDir) };
}

export async function resolveRepoContext(deps: WorktreeSyncEngineDeps): Promise<RepoContext | RepoContextRefusal> {
	const identity = await resolveRepoIdentity(deps);
	if ("code" in identity) return identity;
	const { topLevel, gitCommonDir, mainBranch } = identity;
	const worktrees = await listWorktrees(deps, topLevel);
	if (!Array.isArray(worktrees)) return worktrees;
	const hub = worktrees.find((entry) => entry.branchRef === `refs/heads/${mainBranch}`);
	return {
		...identity,
		write: deps.atomicWrite ?? {},
		slug: repoSlug(topLevel, gitCommonDir),
		hubPath: hub?.path,
		worktrees,
	};
}
type RepoContextRefusal = WorktreeSyncRefusal<"not_a_git_repo" | "default_branch_unresolved" | "git_error">;
type ActiveLaneRefusal = WorktreeSyncRefusal<"lane_not_found">;
async function withRepoLifecycleLock<Result>(
	deps: WorktreeSyncEngineDeps,
	operation: (ctx: RepoContext) => Promise<Result>,
): Promise<Result | RepoContextRefusal> {
	const ctx = await resolveRepoContext(deps);
	if ("code" in ctx) return ctx;
	return withFileLock(ctx.paths.lifecycleLockFile, () => operation(ctx));
}
async function withActiveLaneLifecycleLock<Result>(
	deps: WorktreeSyncEngineDeps,
	laneKey: string,
	operation: (ctx: RepoContext, lane: LaneRegistration) => Promise<Result>,
): Promise<Result | RepoContextRefusal | ActiveLaneRefusal> {
	return withRepoLifecycleLock<Result | ActiveLaneRefusal>(deps, async (ctx) => {
		const lane = await readLane(ctx.paths, laneKey);
		if (!lane || lane.status === "released") {
			return { code: "lane_not_found", message: `no active lane '${laneKey}'` };
		}
		return operation(ctx, lane);
	});
}
type LaneHead = Pick<LaneFacts, "branchSha" | "fresh" | "registrationStatus" | "worktreePresent">;

/** G3/G8/G9 share this freshness definition. Mutation checks need no full status or history counts. */
export async function deriveLaneHead(
	deps: WorktreeSyncEngineDeps,
	ctx: RepoIdentity,
	lane: LaneRegistration,
): Promise<LaneHead | WorktreeSyncRefusal<"git_error">> {
	const branchSha = await revParseBranch(deps, ctx.topLevel, lane.branch);
	if (typeof branchSha === "object") return branchSha;
	if (branchSha && branchSha.length !== ctx.mainSha.length)
		return { code: "git_error", message: "inconsistent commit ID lengths in lane history" };
	const fresh = branchSha ? await isAncestor(deps, ctx.topLevel, ctx.mainSha, branchSha) : false;
	if (typeof fresh !== "boolean") return fresh;
	return { branchSha, fresh, registrationStatus: lane.status, worktreePresent: fileExists(deps, lane.worktreePath) };
}

export async function deriveLaneFacts(
	deps: WorktreeSyncEngineDeps,
	ctx: RepoContext,
	lane: LaneRegistration,
): Promise<LaneFacts | WorktreeSyncRefusal<"git_error">> {
	const head = await deriveLaneHead(deps, ctx, lane);
	if ("code" in head) return head;
	const { branchSha } = head;
	let aheadOfMain = 0;
	let behindMain = 0;
	if (branchSha) {
		const counts = await runGit(deps, ctx.topLevel, [
			"rev-list",
			"--left-right",
			"--count",
			`${ctx.mainSha}...${branchSha}`,
		]);
		const split = /^(\d+)[ \t]+(\d+)$/.exec(counts.stdout.trim());
		if (counts.code !== 0 || !completeGitOutput(counts) || !split)
			return gitError("could not verify the lane divergence", counts);
		behindMain = Number(split[1]);
		aheadOfMain = Number(split[2]);
		if (!Number.isSafeInteger(behindMain) || !Number.isSafeInteger(aheadOfMain) || head.fresh !== (behindMain === 0))
			return gitError("inconsistent lane divergence", counts);
	}
	const state = await rebaseState(deps, lane);
	if (state.code === "git_error") return state;
	const worktreePresent = state.code !== "worktree_missing";
	const paths = worktreePresent ? await dirtyPaths(deps, lane.worktreePath) : [];
	if (!Array.isArray(paths)) return paths;
	const owner = laneOwner(lane);
	return {
		laneKey: lane.laneKey,
		branch: lane.branch,
		worktreePath: lane.worktreePath,
		...head,
		dirty: paths.length > 0,
		rebaseInProgress: state.code === "ok" && state.active,
		aheadOfMain,
		behindMain,
		worktreePresent,
		...(owner !== undefined ? { ownerAlive: judgeOwner(owner, deps) !== "dead" } : {}),
	};
}
function sanitizeScope(scope: string): string {
	const cleaned = scope
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	return cleaned || "adhoc";
}
export interface CreateLaneArgs {
	laneKey?: string;
	goalId?: string;
	requirementId?: string;
	/** The commit the lane starts from (a full sha); unset starts it from the main branch. */
	base?: string;
}
export async function createLane(deps: WorktreeSyncEngineDeps, args: CreateLaneArgs = {}): Promise<CreateLaneResult> {
	const ctx = await resolveRepoContext(deps);
	if ("code" in ctx) return ctx;
	return withFileLock(ctx.paths.lifecycleLockFile, async () => {
		if (args.laneKey !== undefined && !WORKTREE_LANE_KEY_PATTERN.test(args.laneKey)) {
			return {
				code: "invalid_lane_key",
				message: `laneKey '${args.laneKey}' is invalid: lowercase alphanumerics and inner dashes, max 63 chars`,
			};
		}
		const lanes = await listLanes(ctx.paths);
		const activeCount = lanes.filter((lane) => lane.status === "active").length;
		if (activeCount >= deps.options.maxLanes) {
			return {
				code: "max_lanes_reached",
				message: `active lane limit reached (${activeCount}/${deps.options.maxLanes}); release a lane first`,
			};
		}
		const taken = new Set(lanes.filter((lane) => lane.status !== "released").map((lane) => lane.laneKey));
		// Allocate the lowest free scope index, never interpreting a failed ref lookup as absence.
		const scope = sanitizeScope(args.goalId ?? "adhoc");
		let laneKey: string;
		for (let n = 1; ; n++) {
			laneKey = args.laneKey ?? `${scope}-${n}`;
			if (!taken.has(laneKey) && !fileExists(deps, join(deps.worktreesBaseDir, ctx.slug, laneKey))) {
				const tip = await revParseBranch(deps, ctx.topLevel, laneBranch(laneKey));
				if (typeof tip === "object") return tip;
				if (tip === undefined) break;
			}
			if (args.laneKey !== undefined) {
				return {
					code: "lane_exists",
					message: `lane '${args.laneKey}' already exists (registration, branch, or checkout)`,
				};
			}
		}
		const branch = laneBranch(laneKey);
		const worktreePath = join(deps.worktreesBaseDir, ctx.slug, laneKey);
		if (args.base !== undefined && !fullCommitSha(args.base)) {
			return { code: "git_error", message: `lane base '${args.base}' is not a full commit sha` };
		}
		const base = args.base ?? ctx.mainBranch;
		const add = await runGit(deps, ctx.topLevel, ["worktree", "add", "-b", branch, worktreePath, base]);
		if (add.code !== 0) return gitError(`git worktree add failed for lane '${laneKey}'`, add);
		const at = nowIso(deps);
		const lane: LaneRegistration = {
			laneKey,
			branch,
			worktreePath,
			sourceCheckout: ctx.topLevel,
			status: "active",
			createdAt: at,
			updatedAt: at,
			...(args.goalId !== undefined ? { goalId: args.goalId } : {}),
			...(args.requirementId !== undefined ? { requirementId: args.requirementId } : {}),
			owner: processOwnerFor(deps.pid),
			...(deps.sessionId !== undefined ? { ownerSessionId: deps.sessionId } : {}),
		};
		await writeLane(ctx.paths, lane, ctx.write);
		await appendAuditEvent(
			ctx.paths,
			{ event: "lane_created", laneKey, branch, baseSha: args.base ?? ctx.mainSha },
			at,
		);
		return { code: "ok", lane };
	});
}
export async function bindLaneWorker(
	deps: WorktreeSyncEngineDeps,
	args: BindLaneWorkerArgs,
): Promise<BindLaneWorkerResult> {
	const ctx = await resolveRepoContext(deps);
	if ("code" in ctx) return { code: "store_error", message: ctx.message };
	return bindRegisteredLaneWorker(ctx, deps, args);
}
export interface ReleaseLaneArgs {
	laneKey: string;
	/** Required as exactly "yes-discard-lane" to release a lane with unlanded commits or dirty files (G11). */
	confirm?: string;
	/**
	 * Require this worker binding under the registry lock. Null requires an unclaimed lane
	 * (cleanup before dispatch), while an omitted expectation permits an operator release.
	 */
	expectBoundLaneId?: string | null;
}
export async function releaseLane(deps: WorktreeSyncEngineDeps, args: ReleaseLaneArgs): Promise<ReleaseLaneResult> {
	return withRepoLifecycleLock<ReleaseLaneResult>(deps, async (ctx) => {
		const lane = await readLane(ctx.paths, args.laneKey);
		if (!lane) return { code: "lane_not_found", message: `no registered lane '${args.laneKey}'` };
		if (lane.status === "released") return { code: "released", laneKey: lane.laneKey };
		if (args.expectBoundLaneId !== undefined && (lane.boundLaneId ?? null) !== args.expectBoundLaneId) {
			return {
				code: "lane_bound_elsewhere",
				message: `lane '${lane.laneKey}' is ${lane.boundLaneId ? `bound to worker ${lane.boundLaneId}` : "not bound to a worker"}, expected ${args.expectBoundLaneId ?? "an unbound lane"}; it was not released`,
			};
		}
		if (ownerConflicts(deps, lane)) {
			return {
				code: "lane_owner_conflict",
				message: `lane '${lane.laneKey}' is owned by another live session (pid ${lane.owner?.pid}); only its owner may release it`,
			};
		}
		const facts = await deriveLaneFacts(deps, ctx, lane);
		if ("code" in facts) return facts;
		let landed = true;
		if (facts.branchSha) {
			const ancestry = await isAncestor(deps, ctx.topLevel, facts.branchSha, ctx.mainSha);
			if (typeof ancestry !== "boolean") return ancestry;
			landed = ancestry;
		}
		const unlandedWork = (facts.branchSha !== undefined && !landed) || facts.dirty;
		let discardSnapshot = false;
		const discardConfirmed = args.confirm === "yes-discard-lane";
		if (unlandedWork && !discardConfirmed) {
			return {
				code: "lane_unlanded_work",
				message:
					`lane '${lane.laneKey}' has ${facts.dirty ? "uncommitted changes" : ""}` +
					`${facts.dirty && !landed ? " and " : ""}${!landed ? `${facts.aheadOfMain} unlanded commit(s)` : ""}; ` +
					`land it first, or pass confirm:"yes-discard-lane" to discard`,
			};
		}
		if (facts.worktreePresent) {
			const receipt = workerDependencyReceipt(ctx.paths.lanesDir, lane);
			try {
				await unlinkWorkerDependencies(lane.worktreePath, receipt);
			} catch (error) {
				if (!(error instanceof WorkerDependencyChanges)) return { code: "git_error", message: String(error) };
				if (!discardConfirmed)
					return {
						code: "lane_unlanded_work",
						message: `${error.message}. Inspect the private dependencies or pass confirm:"yes-discard-lane" to discard the lane`,
					};
				// Git owns whole-lane discard. Retain the receipt if Git fails so retries still see the changes.
				discardSnapshot = true;
			}
			const removeArgs = ["worktree", "remove", ...(unlandedWork ? ["--force"] : []), lane.worktreePath];
			const remove = await runGit(deps, ctx.topLevel, removeArgs);
			if (remove.code !== 0) return gitError(`git worktree remove failed for lane '${lane.laneKey}'`, remove);
			if (discardSnapshot) await unlink(receipt);
		}
		if (facts.branchSha) {
			const del = await runGit(deps, ctx.topLevel, ["branch", unlandedWork ? "-D" : "-d", lane.branch]);
			if (del.code !== 0) return gitError(`git branch delete failed for lane '${lane.laneKey}'`, del);
		}
		await runGit(deps, ctx.topLevel, ["worktree", "prune"]);
		const at = nowIso(deps);
		await writeLane(ctx.paths, { ...lane, status: "released", updatedAt: at }, ctx.write);
		await appendAuditEvent(
			ctx.paths,
			{
				event: "lane_released",
				laneKey: lane.laneKey,
				...(unlandedWork || discardSnapshot ? { discarded: true } : {}),
			},
			at,
		);
		return { code: "released", laneKey: lane.laneKey };
	});
}
/** Lane worktrees git knows about that the registry does not (yet) track: a valid `pi/wt/<key>`
 * branch, key not already registered, checkout still present. One derivation shared by the
 * write-free no-op guard below and the re-registration pass, rather than two copies of the same
 * filter. */
function findUnregisteredLaneWorktrees(
	deps: WorktreeSyncEngineDeps,
	worktrees: WorktreeListEntry[],
	registered: Set<string>,
): Array<{ laneKey: string; path: string }> {
	const found: Array<{ laneKey: string; path: string }> = [];
	for (const entry of worktrees) {
		const ref = entry.branchRef;
		if (!ref?.startsWith(`refs/heads/${LANE_BRANCH_PREFIX}`)) continue;
		const laneKey = ref.slice(`refs/heads/${LANE_BRANCH_PREFIX}`.length);
		if (registered.has(laneKey) || !WORKTREE_LANE_KEY_PATTERN.test(laneKey)) continue;
		if (!fileExists(deps, entry.path)) continue;
		found.push({ laneKey, path: entry.path });
	}
	return found;
}
async function reconcileLandingTransaction(
	deps: WorktreeSyncEngineDeps,
	ctx: RepoContext,
): Promise<WorktreeSyncRefusal<"git_error"> | undefined> {
	// Read under the integration lock. A previous holder may have finished or replaced the record.
	const transaction = await readLandingTransaction(ctx.paths);
	if (!transaction) return undefined;
	const currentMainSha = await revParseBranch(deps, ctx.topLevel, ctx.mainBranch);
	if (typeof currentMainSha === "object") return currentMainSha;
	if (currentMainSha === transaction.priorMainSha) {
		await clearLandingTransaction(ctx.paths);
		return undefined;
	}
	if (currentMainSha !== transaction.testedTipSha) {
		return {
			code: "git_error",
			message: `landing transaction is ambiguous: main is ${currentMainSha?.slice(0, 12) ?? "missing"}, expected prior ${transaction.priorMainSha.slice(0, 12)} or tested ${transaction.testedTipSha.slice(0, 12)}`,
		};
	}
	const result = await completeLanding(deps, ctx, transaction, "recovery");
	return typeof result === "number" ? undefined : result;
}
/** The named ref is at the gated tip. Resume from the last durable stage under the integration lock. */
async function completeLanding(
	deps: WorktreeSyncEngineDeps,
	ctx: RepoContext,
	transaction: LandingTransaction,
	changedFiles: number | "recovery",
): Promise<number | WorktreeSyncRefusal<"git_error">> {
	if (transaction.stage === "ready_to_merge") {
		const refresh = await refreshLandedHub(deps, ctx, transaction);
		if (refresh) return refresh;
		transaction = { ...transaction, stage: "main_moved" };
		await writeLandingTransaction(ctx.paths, transaction, ctx.write);
	}
	const previous = await readEpoch(ctx.paths);
	let epoch = previous?.epoch ?? 0;
	const at = nowIso(deps);
	if (changedFiles !== "recovery" || previous?.mainSha !== transaction.testedTipSha) {
		epoch++;
		await writeEpoch(
			ctx.paths,
			{
				epoch,
				mainSha: transaction.testedTipSha,
				previousMainSha: transaction.priorMainSha,
				landedLaneKey: transaction.laneKey,
				landedAt: at,
				changedPaths: transaction.changedPaths,
				changedPathsTruncated: transaction.changedPathsTruncated,
			},
			ctx.write,
		);
		transaction = { ...transaction, stage: "epoch_written" };
		await writeLandingTransaction(ctx.paths, transaction, ctx.write);
	}
	if (transaction.stage !== "audit_logged") {
		await appendAuditEvent(
			ctx.paths,
			{
				...(changedFiles === "recovery"
					? { event: "epoch_reconciled" }
					: { event: "epoch_advanced", previousMainSha: transaction.priorMainSha, changedFiles }),
				epoch,
				laneKey: transaction.laneKey,
				mainSha: transaction.testedTipSha,
				gate: transaction.gate,
			},
			at,
		);
		await writeLandingTransaction(ctx.paths, { ...transaction, stage: "audit_logged" }, ctx.write);
	}
	await clearLandingTransaction(ctx.paths);
	return epoch;
}
/**
 * Startup/repair pass (mirrors the herdr session reconcile): diff the registry against git
 * reality, mark orphans (never delete -- G11), re-register lane worktrees git still knows that
 * the registry lost (a deleted store is fully rebuildable), self-heal orphan registrations whose
 * worktree+branch actually exist, clear dead owners, and release a provably-stale lock.
 */
export async function reconcile(deps: WorktreeSyncEngineDeps): Promise<ReconcileResult> {
	const ctx = await resolveRepoContext(deps);
	if ("code" in ctx) return ctx;
	let worktrees = ctx.worktrees;
	if (await readLandingTransaction(ctx.paths)) {
		const recoveryLock = await acquireIntegrationLock(
			ctx.paths,
			{ ...processOwnerFor(deps.pid), sessionId: deps.sessionId, laneKey: "reconcile" },
			{ now: deps.now, host: deps.host, observe: deps.observe },
		);
		if (!recoveryLock.acquired) {
			return { code: "git_error", message: "landing transaction recovery is blocked by an active integration lock" };
		}
		try {
			const recovery = await reconcileLandingTransaction(deps, ctx);
			if (recovery) return recovery;
		} finally {
			await releaseIntegrationLock(ctx.paths, recoveryLock.token, { now: deps.now });
		}
		// The recovery lock may have delayed discovery across a checkout change.
		const current = await listWorktrees(deps, ctx.topLevel);
		if (!Array.isArray(current)) return current;
		worktrees = current;
	}
	const lanes = await listLanes(ctx.paths);
	const registered = new Set(lanes.map((lane) => lane.laneKey));
	const unregisteredWorktrees = findUnregisteredLaneWorktrees(deps, worktrees, registered);
	// Write-free fast path: worktree-sync now starts in every session, so a mere session open in a
	// git repo must never create `<git-common-dir>/pi-worktree-sync/`. When the store does not exist
	// yet and git shows nothing to recover, there is genuinely nothing to reconcile -- one early
	// determination, then skip every write below (writeLane/appendAuditEvent/releaseIntegrationLock)
	// rather than guarding each call individually. Once the store exists, or findings occur, the pass
	// runs below; its reconcile_summary audit is appended only when it changed something.
	if (!fileExists(deps, ctx.paths.root) && unregisteredWorktrees.length === 0) {
		return {
			code: "reconciled",
			orphanedLaneKeys: [],
			reRegisteredLaneKeys: [],
			ownerClearedLaneKeys: [],
			staleLockReleased: false,
		};
	}
	const at = nowIso(deps);
	const orphanedLaneKeys: string[] = [];
	const reRegisteredLaneKeys: string[] = [];
	const ownerClearedLaneKeys: string[] = [];
	// Each lane is settled under the repo lifecycle lock, from the lane read again under it: the listing above is older
	// than any `releaseLane` another session committed meanwhile, and a write built from the listing would bring the
	// released lane back.
	for (const listed of lanes) {
		if (listed.status === "released") continue;
		const branchSha = await revParseBranch(deps, ctx.topLevel, listed.branch);
		if (typeof branchSha === "object") return branchSha;
		const present = branchSha !== undefined && fileExists(deps, listed.worktreePath);
		await withFileLock(ctx.paths.lifecycleLockFile, async () => {
			const lane = await readLane(ctx.paths, listed.laneKey);
			if (!lane || lane.status === "released") {
				harnessLog.info("worktree", "reconcile left a lane released by another session", {
					laneKey: listed.laneKey,
				});
				return;
			}
			let next = lane;
			if (lane.status === "active" && !present) {
				next = { ...next, status: "orphaned", updatedAt: at };
				orphanedLaneKeys.push(lane.laneKey);
				await appendAuditEvent(ctx.paths, { event: "lane_orphaned", laneKey: lane.laneKey }, at);
			} else if (lane.status === "orphaned" && present) {
				// Self-heal: the checkout and branch are back (or never really left) -- active again.
				next = { ...next, status: "active", updatedAt: at };
				reRegisteredLaneKeys.push(lane.laneKey);
				await appendAuditEvent(ctx.paths, { event: "lane_reregistered", laneKey: lane.laneKey }, at);
			}
			// Only an owner `judgeOwner` finds `dead` is cleared; a record whose owner names no valid pid owns nothing.
			const owner = laneOwner(next);
			if (next.owner !== undefined && (owner === undefined || judgeOwner(owner, deps) === "dead")) {
				const { owner: _owner, ownerSessionId: _session, ...rest } = next;
				next = { ...rest, updatedAt: at };
				ownerClearedLaneKeys.push(lane.laneKey);
			}
			if (next !== lane) await writeLane(ctx.paths, next, ctx.write);
		});
	}
	// Lane worktrees git knows but the registry does not: rebuild identity from git facts (its source checkout, unknown,
	// as this session's: `findLaneCheckout`), unless a session registered (or released) that key since the listing.
	for (const { laneKey, path } of unregisteredWorktrees) {
		const registeredNow = await withFileLock(ctx.paths.lifecycleLockFile, async () => {
			if (await readLane(ctx.paths, laneKey)) return true;
			await writeLane(
				ctx.paths,
				{
					laneKey,
					branch: `${LANE_BRANCH_PREFIX}${laneKey}`,
					worktreePath: path,
					sourceCheckout: ctx.topLevel,
					status: "active",
					createdAt: at,
					updatedAt: at,
				},
				ctx.write,
			);
			return false;
		});
		if (registeredNow) continue;
		reRegisteredLaneKeys.push(laneKey);
		await appendAuditEvent(ctx.paths, { event: "lane_reregistered", laneKey }, at);
	}
	// Provably-stale integration lock: proven-dead same-host owner (never a foreign, live, or unprovable one).
	let staleLockReleased = false;
	const holder = await readLockHolder(ctx.paths);
	if (holder && judgeOwner(holder, deps) === "dead") {
		staleLockReleased = await releaseIntegrationLock(ctx.paths, holder.token, { now: deps.now });
	}
	// Audit only a reconcile that changed something: every session start runs this pass, and an
	// unconditional summary grew events.jsonl on each open of an already-consistent repository.
	if (
		orphanedLaneKeys.length > 0 ||
		reRegisteredLaneKeys.length > 0 ||
		ownerClearedLaneKeys.length > 0 ||
		staleLockReleased
	) {
		await appendAuditEvent(
			ctx.paths,
			{
				event: "reconcile_summary",
				orphaned: orphanedLaneKeys,
				reRegistered: reRegisteredLaneKeys,
				ownersCleared: ownerClearedLaneKeys,
				staleLockReleased,
			},
			at,
		);
	}
	return { code: "reconciled", orphanedLaneKeys, reRegisteredLaneKeys, ownerClearedLaneKeys, staleLockReleased };
}
/**
 * Deterministic conflict-resolution substrate (D7): rerere replay (the rr-cache lives in the common
 * dir, so one resolution replays identically in every worktree) and zdiff3 hunks. Passed per
 * rebase-driving command with `git -c`, never persisted: writing it into the shared `.git/config`
 * changed the owner's repository for every checkout and was never reverted on release.
 */
const CONFLICT_SUBSTRATE_CONFIG = [
	"-c",
	"rerere.enabled=true",
	"-c",
	"rerere.autoUpdate=true",
	"-c",
	"merge.conflictStyle=zdiff3",
] as const;
function readFileMaybe(deps: WorktreeSyncEngineDeps, path: string): string | undefined {
	if (deps.readFile) return deps.readFile(path);
	try {
		return readFileSync(path, "utf-8");
	} catch {
		return undefined;
	}
}
/** A rebase is in progress iff the worktree's rebase-merge or rebase-apply state dir exists. */
async function rebaseState(
	deps: WorktreeSyncEngineDeps,
	lane: LaneRegistration,
): Promise<
	| { code: "ok"; active: boolean; mergeDir: string; applyDir: string }
	| WorktreeSyncRefusal<"git_error">
	| WorktreeSyncRefusal<"worktree_missing">
> {
	const { worktreePath, laneKey } = lane;
	if (!fileExists(deps, worktreePath))
		return { code: "worktree_missing", message: `lane '${laneKey}' checkout missing at ${worktreePath}` };
	const gitPaths = await runGit(deps, worktreePath, [
		"rev-parse",
		"--path-format=absolute",
		"--git-path",
		"rebase-merge",
		"--git-path",
		"rebase-apply",
	]);
	const [mergeDir, applyDir, extra] = gitPaths.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
	if (gitPaths.code !== 0 || !completeGitOutput(gitPaths) || !mergeDir || !applyDir || extra !== undefined)
		return gitError("could not establish the worktree rebase state", gitPaths);
	return { code: "ok", active: fileExists(deps, mergeDir) || fileExists(deps, applyDir), mergeDir, applyDir };
}
async function changedPaths(deps: WorktreeSyncEngineDeps, cwd: string, range: string) {
	// Disable rename detection so both the removed source and the added destination reach G6.
	const result = await runGit(deps, cwd, [
		"diff",
		"--name-only",
		"--no-renames",
		"--ignore-submodules=none",
		"-z",
		range,
		"--",
	]);
	return parseChangedPaths(result);
}
async function readWorktreeStatus(
	deps: WorktreeSyncEngineDeps,
	worktreePath: string,
): Promise<{ paths: string[]; unmerged: string[] } | WorktreeSyncRefusal<"git_error">> {
	const status = await runGit(deps, worktreePath, [
		"status",
		"--porcelain=v2",
		"-z",
		"--untracked-files=all",
		"--ignore-submodules=none",
	]);
	return parseWorktreeStatus(status);
}
/** Complete paths with local modifications; unreadable/truncated status is not evidence of cleanliness. */
export async function dirtyPaths(deps: WorktreeSyncEngineDeps, worktreePath: string) {
	const status = await readWorktreeStatus(deps, worktreePath);
	return "code" in status ? status : status.paths;
}
async function checkHubLandChanges(
	deps: WorktreeSyncEngineDeps,
	hubPath: string,
	changed: ReadonlySet<string>,
): Promise<WorktreeSyncRefusal<"hub_dirty" | "git_error"> | undefined> {
	const status = await readWorktreeStatus(deps, hubPath);
	if ("code" in status) return status;
	const endangered = [...new Set([...status.unmerged, ...overlappingPaths(status.paths, changed)])];
	if (endangered.length === 0) return undefined;
	return {
		code: "hub_dirty",
		message: `hub checkout has local modifications to ${endangered.length} file(s) this land would update; commit/stash them first (G6)`,
		paths: endangered.slice(0, 50),
	};
}
/** Carry local index/worktree changes forward from the actual prior tree, including on transaction replay. */
async function refreshLandedHub(
	deps: WorktreeSyncEngineDeps,
	ctx: RepoContext,
	transaction: LandingTransaction,
): Promise<WorktreeSyncRefusal<"git_error"> | undefined> {
	const incomplete = "main advanced, but its checkout refresh is incomplete; retain the landing record and reconcile";
	if (!ctx.hubPath) return { code: "git_error", message: `${incomplete}: main has no hub checkout` };
	const checkedOut = await runGit(deps, ctx.hubPath, ["symbolic-ref", "--short", "HEAD"]);
	if (checkedOut.code !== 0 || !completeGitOutput(checkedOut) || checkedOut.stdout.trim() !== ctx.mainBranch) {
		return {
			code: "git_error",
			message: `${incomplete}: refusing to refresh a checkout outside '${ctx.mainBranch}'`,
		};
	}
	if ((await revParseBranch(deps, ctx.topLevel, ctx.mainBranch)) !== transaction.testedTipSha) {
		return { code: "git_error", message: `${incomplete}: main no longer names the tested tip` };
	}
	// Two-tree merge carries unchanged paths' index entries forward and refuses conflicting local edits. Replaying after
	// a successful refresh also keeps entries already at the target; reset --merge would erase unrelated staged work.
	const refresh = await runGit(deps, ctx.hubPath, [
		"read-tree",
		"-m",
		"-u",
		transaction.priorMainSha,
		transaction.testedTipSha,
	]);
	if (refresh.code !== 0 || !completeGitOutput(refresh)) return gitError(incomplete, refresh);
	if ((await revParseBranch(deps, ctx.topLevel, ctx.mainBranch)) !== transaction.testedTipSha) {
		return { code: "git_error", message: `${incomplete}: main changed during checkout refresh` };
	}
	return undefined;
}
/** One NUL-delimited index snapshot owns both conflict paths and their stage classifications. */
async function unmergedFiles(
	deps: WorktreeSyncEngineDeps,
	worktreePath: string,
): Promise<ConflictWorklistFile[] | WorktreeSyncRefusal<"git_error">> {
	const index = await runGit(deps, worktreePath, ["ls-files", "-u", "-z"]);
	if (index.code !== 0 || !completeGitOutput(index) || (index.stdout && !index.stdout.endsWith("\0")))
		return gitError("could not read the complete unmerged index", index);
	const stages = new Map<string, number>();
	for (const entry of index.stdout.split("\0")) {
		if (!entry) continue;
		const match = /^\d+ [0-9a-f]+ ([123])\t(.+)$/s.exec(entry);
		if (!match) return gitError("invalid unmerged index entry", index);
		const path = match[2]!;
		stages.set(path, (stages.get(path) ?? 0) | (1 << (Number(match[1]) - 1)));
	}
	// The stage bits are base, ours and theirs respectively.
	const kinds: Record<number, ConflictWorklistFile["kind"]> = {
		7: "both_modified",
		6: "both_added",
		5: "deleted_by_us",
		3: "deleted_by_them",
	};
	return Array.from(stages, ([path, mask]) => ({ path, kind: kinds[mask] ?? "unknown", resolvedByRerere: false }));
}
/** Read progress from the same rebase paths that established the current stop. */
async function buildWorklist(
	deps: WorktreeSyncEngineDeps,
	worktreePath: string,
	{ mergeDir, applyDir }: { mergeDir: string; applyDir: string },
	files: ConflictWorklistFile[],
): Promise<ConflictWorklist> {
	const readCounter = (dir: string, doneName: string, totalName: string): string | undefined => {
		const done = readFileMaybe(deps, join(dir, doneName))?.trim();
		const total = readFileMaybe(deps, join(dir, totalName))?.trim();
		return done && total ? `${done}/${total}` : undefined;
	};
	const step = readCounter(mergeDir, "msgnum", "end") ?? readCounter(applyDir, "next", "last") ?? "?";
	const sha = readFileMaybe(deps, join(mergeDir, "stopped-sha"))?.trim();
	if (!sha) return { step, files };
	const subject = await runGit(deps, worktreePath, ["log", "-1", "--format=%s", sha]);
	return { step, files, stoppedAtCommit: { sha, subject: subject.code === 0 ? subject.stdout.trim() : "" } };
}
const CONFLICT_MARKER_RE = /^(?:<{7}|={7}|>{7}|\|{7})/m;
/**
 * Mechanically drive an in-progress rebase forward: finish it, stop at the next REAL conflict
 * (returning its worklist), auto-continue stops that rerere fully replayed, and skip steps that
 * provably reduced to nothing (their changes already landed). Bounded; never guesses -- an
 * unrecognized stop state surfaces as git_error with the evidence.
 */
async function driveRebase(
	deps: WorktreeSyncEngineDeps,
	ctx: RepoContext,
	lane: LaneRegistration,
	first: "start" | "continue",
): Promise<
	| { code: "sync_clean"; laneKey: string; autoContinued: number }
	| { code: "sync_conflicts"; laneKey: string; worklist: ConflictWorklist }
	| WorktreeSyncRefusal<"git_error" | "worktree_missing">
> {
	const worktreePath = lane.worktreePath;
	let autoContinued = 0;
	let action = first === "start" ? ctx.mainSha : "--continue";
	for (let iteration = 0; iteration <= 1000; iteration++) {
		const result = await runGit(deps, worktreePath, ["rebase", action]);
		const state = action === ctx.mainSha && result.code === 0 ? undefined : await rebaseState(deps, lane);
		if (state && state.code !== "ok") return state;
		if (!state?.active) {
			if (result.code !== 0) return gitError(`git rebase ${action} failed for lane '${lane.laneKey}'`, result);
			await appendAuditEvent(
				ctx.paths,
				{ event: "sync_completed", laneKey: lane.laneKey, autoContinued },
				nowIso(deps),
			);
			return { code: "sync_clean", laneKey: lane.laneKey, autoContinued };
		}
		const unmerged = await unmergedFiles(deps, worktreePath);
		if (!Array.isArray(unmerged)) return unmerged;
		if (unmerged.length > 0) {
			const worklist = await buildWorklist(deps, worktreePath, state, unmerged);
			await appendAuditEvent(
				ctx.paths,
				{ event: "sync_conflicts", laneKey: lane.laneKey, step: worklist.step, files: worklist.files.length },
				nowIso(deps),
			);
			return { code: "sync_conflicts", laneKey: lane.laneKey, worklist };
		}
		if (result.code !== 0 && action === "--skip") return gitError("git rebase --skip failed", result);
		// A manual continuation can stop on a new step already staged by rerere.
		// Only a failed automatic attempt at that step can justify skipping it.
		if (iteration > 0 && result.code !== 0 && action === "--continue") {
			// Skip only when both index and worktree prove the stopped step is empty.
			const staged = await runGit(deps, worktreePath, ["diff", "--cached", "--quiet"]);
			const unstaged = await runGit(deps, worktreePath, ["diff", "--quiet"]);
			if (staged.code !== 0 || unstaged.code !== 0)
				return gitError("git rebase --continue failed in an unrecognized state", result);
			action = "--skip";
		} else {
			action = "--continue";
			autoContinued++;
		}
	}
	return {
		code: "git_error",
		message: "rebase drive exceeded 1000 mechanical steps; aborting the drive (rebase left in progress)",
	};
}
export interface SyncLaneArgs {
	laneKey: string;
}
/**
 * Rebase current main into the lane branch, locally (the awareness half of "perfect sync"; the
 * land gate is the enforcement half). Pins the main sha it derived so a concurrent land cannot
 * change this sync's meaning mid-flight (D-pinned-sha). Conflicts leave the rebase in progress
 * and return a structured worklist; `continueSync` verifies and drives on.
 */
export async function syncLane(deps: WorktreeSyncEngineDeps, args: SyncLaneArgs): Promise<SyncLaneResult> {
	return withActiveLaneLifecycleLock<SyncLaneResult>(deps, args.laneKey, async (ctx, lane) => {
		const facts = await deriveLaneFacts(deps, ctx, lane);
		if ("code" in facts) return facts;
		if (!facts.worktreePresent) {
			return {
				code: "worktree_missing",
				message: `lane '${lane.laneKey}' checkout missing at ${lane.worktreePath}`,
			};
		}
		if (facts.rebaseInProgress) {
			return {
				code: "rebase_in_progress",
				message: `lane '${lane.laneKey}' has a rebase in progress; resolve and call continue, or abort_sync`,
			};
		}
		if (facts.fresh) {
			return { code: "sync_clean", laneKey: lane.laneKey, alreadyFresh: true, autoContinued: 0 };
		}
		if (facts.dirty) {
			const paths = await dirtyPaths(deps, lane.worktreePath);
			if (!Array.isArray(paths)) return paths;
			return {
				code: "lane_dirty",
				message: `lane '${lane.laneKey}' has uncommitted changes; commit them on the lane branch, then sync`,
				paths,
			};
		}
		await appendAuditEvent(
			ctx.paths,
			{ event: "sync_started", laneKey: lane.laneKey, ontoSha: ctx.mainSha },
			nowIso(deps),
		);
		const driven = await driveRebase(deps, ctx, lane, "start");
		if (driven.code === "sync_clean") return { ...driven, alreadyFresh: false };
		return driven;
	});
}
/**
 * G9: verify the agent's conflict resolution mechanically (zero conflict markers by byte-scan --
 * the agent never self-certifies), stage it, and drive the rebase on. More conflicts return the
 * next worklist; completion returns sync_clean.
 */
export async function continueSync(deps: WorktreeSyncEngineDeps, args: SyncLaneArgs): Promise<ContinueSyncResult> {
	return withActiveLaneLifecycleLock<ContinueSyncResult>(deps, args.laneKey, async (ctx, lane) => {
		const state = await rebaseState(deps, lane);
		if (state.code !== "ok") return state;
		if (!state.active) {
			return {
				code: "no_rebase_in_progress",
				message: `lane '${lane.laneKey}' has no rebase in progress; use sync`,
			};
		}
		const files = await unmergedFiles(deps, lane.worktreePath);
		if (!Array.isArray(files)) return files;
		const unmerged = files.map((file) => file.path);
		const withMarkers = unmerged.filter((path) => {
			const content = readFileMaybe(deps, join(lane.worktreePath, path));
			return content !== undefined && CONFLICT_MARKER_RE.test(content);
		});
		if (withMarkers.length > 0) {
			return {
				code: "conflict_markers_present",
				message: `${withMarkers.length} file(s) still contain conflict markers; resolve them fully, then continue`,
				paths: withMarkers,
			};
		}
		if (unmerged.length > 0) {
			const add = await runGit(deps, lane.worktreePath, ["--literal-pathspecs", "add", "--", ...unmerged]);
			if (add.code !== 0) return gitError("git add of resolved paths failed", add);
		}
		return driveRebase(deps, ctx, lane, "continue");
	});
}
/** Abort an in-progress sync rebase: the lane returns to its pre-sync tip -- still stale, and
 * honestly reported as such by status. */
export async function abortSync(deps: WorktreeSyncEngineDeps, args: SyncLaneArgs): Promise<AbortSyncResult> {
	return withActiveLaneLifecycleLock<AbortSyncResult>(deps, args.laneKey, async (ctx, lane) => {
		const state = await rebaseState(deps, lane);
		if (state.code === "git_error") return state;
		if (state.code === "worktree_missing" || !state.active) {
			return { code: "no_rebase_in_progress", message: `lane '${lane.laneKey}' has no rebase in progress` };
		}
		const abort = await runGit(deps, lane.worktreePath, ["rebase", "--abort"]);
		if (abort.code !== 0) return gitError("git rebase --abort failed", abort);
		await appendAuditEvent(ctx.paths, { event: "sync_aborted", laneKey: lane.laneKey }, nowIso(deps));
		return { code: "ok", laneKey: lane.laneKey };
	});
}
export interface LandLaneArgs {
	laneKey: string;
	/** "on" runs gateCommand (G4); "off" is the owner-level opt-out, recorded per land event. */
	gate: "on" | "off";
	gateCommand?: string;
	gateTimeoutMs?: number;
}
const DEFAULT_GATE_TIMEOUT_MS = 900_000;
/**
 * The land gate -- the ONLY door to main (G1-G7). Serialized under the integration lock; every
 * precondition is re-derived INSIDE the lock (the compare-and-swap that makes the whole system
 * race-free: even if every notification failed, a stale lane cannot land). Main only ever moves
 * by ff-only merge of an already-rebased lane branch; a successful land bumps the epoch and
 * broadcasts in the same critical section.
 */
export async function landLane(deps: WorktreeSyncEngineDeps, args: LandLaneArgs): Promise<LandResult> {
	const result = await withActiveLaneLifecycleLock<LandResult>(deps, args.laneKey, async (ctx, lane) => {
		if (ownerConflicts(deps, lane)) {
			return {
				code: "lane_owner_conflict",
				message: `lane '${lane.laneKey}' is owned by another live session (pid ${lane.owner?.pid}); only its owner may land it`,
			};
		}
		if (args.gate === "on" && !args.gateCommand?.trim()) {
			return {
				code: "gate_command_unset",
				message:
					'no gate command configured; set worktreeSync.gateCommand (or worktreeSync.gate: "off" as an owner-level opt-out)',
			};
		}
		const acquisition = await acquireIntegrationLock(
			ctx.paths,
			{
				...processOwnerFor(deps.pid),
				...(deps.sessionId !== undefined ? { sessionId: deps.sessionId } : {}),
				laneKey: lane.laneKey,
			},
			{ now: deps.now, host: deps.host, observe: deps.observe },
		);
		if (!acquisition.acquired) {
			return {
				code: "lock_busy",
				message: acquisition.holder
					? `integration lock held by pid ${acquisition.holder.pid}${acquisition.holder.laneKey ? ` (lane '${acquisition.holder.laneKey}')` : ""}; retry after it lands`
					: "integration lock held; retry shortly",
				...(acquisition.holder ? { holder: acquisition.holder } : {}),
			};
		}
		try {
			// Everything below happens INSIDE the lock: re-derive, never trust pre-lock derivations.
			const recovery = await reconcileLandingTransaction(deps, ctx);
			if (recovery) return recovery;
			const mainShaNow = await revParseBranch(deps, ctx.topLevel, ctx.mainBranch);
			if (typeof mainShaNow === "object") return mainShaNow;
			if (!mainShaNow) {
				return { code: "default_branch_unresolved", message: `main branch '${ctx.mainBranch}' vanished mid-land` };
			}
			const state = await rebaseState(deps, lane);
			if (state.code !== "ok") return state;
			if (state.active) {
				return {
					code: "rebase_in_progress",
					message: `lane '${lane.laneKey}' has a rebase in progress; finish (continue) or abort_sync before landing`,
				};
			}
			const laneDirty = await dirtyPaths(deps, lane.worktreePath);
			if (!Array.isArray(laneDirty)) return laneDirty;
			if (laneDirty.length > 0) {
				return {
					code: "lane_dirty",
					message: `lane '${lane.laneKey}' has uncommitted changes; commit everything on the lane branch first (G2)`,
					paths: laneDirty,
				};
			}
			const tipSha = await revParseBranch(deps, ctx.topLevel, lane.branch);
			if (typeof tipSha === "object") return tipSha;
			if (!tipSha) return { code: "git_error", message: `lane branch '${lane.branch}' has no commits/ref` };
			if (tipSha === mainShaNow) {
				// A no-op land would bump the epoch for nothing (notification churn for every lane).
				return {
					code: "nothing_to_land",
					message: `lane '${lane.laneKey}' has no commits beyond main; nothing to land`,
				};
			}
			const ancestry = await isAncestor(deps, ctx.topLevel, mainShaNow, tipSha);
			if (typeof ancestry !== "boolean") return ancestry;
			if (!ancestry) {
				return {
					code: "stale_lane",
					message: `lane '${lane.laneKey}' does not contain current main (${mainShaNow.slice(0, 12)}); sync first (G3)`,
				};
			}
			if (!ctx.hubPath) {
				return {
					code: "hub_missing",
					message: `main branch '${ctx.mainBranch}' is not checked out in any worktree; landing needs the hub checkout (G5)`,
				};
			}
			const changed = await changedPaths(deps, ctx.topLevel, `${mainShaNow}..${tipSha}`);
			if (!Array.isArray(changed)) return changed;
			// The hub refresh must preserve unrelated edits and needs a fully merged index.
			const changedSet = new Set(changed);
			const hubConflict = await checkHubLandChanges(deps, ctx.hubPath, changedSet);
			deps.signal?.throwIfAborted();
			if (hubConflict) return hubConflict;
			if (args.gate === "on") {
				const gateCommand = (args.gateCommand ?? "").trim();
				const shell = process.platform === "win32" ? "cmd" : "sh";
				const shellFlag = process.platform === "win32" ? "/c" : "-c";
				const gateRun = await deps.exec(shell, [shellFlag, gateCommand], {
					cwd: lane.worktreePath,
					timeout: args.gateTimeoutMs ?? DEFAULT_GATE_TIMEOUT_MS,
					signal: deps.signal,
					maxBuffer: GIT_MAX_BUFFER,
				});
				// A process handling termination can exit zero after a timeout or cancellation.
				const interrupted = gateRun.killed || deps.signal?.aborted;
				if (interrupted || gateRun.code !== 0 || gateRun.errorMessage) {
					const tail = `${gateRun.stdout}\n${gateRun.stderr}`.trim().slice(-4000);
					return {
						code: "gate_failed",
						message: `gate command ${interrupted ? "interrupted" : `failed (exit ${gateRun.code})`} at lane tip ${tipSha.slice(0, 12)} (G4)`,
						gitStderr: tail || gateRun.errorMessage?.slice(0, 4000) || "",
					};
				}
				// The gate is an external process. Re-read the ref after it exits: a worker
				// may have committed while the gate was running, and the branch name is
				// mutable. Never merge a tip that was not the one actually tested.
				const postGateTip = await revParseBranch(deps, ctx.topLevel, lane.branch);
				deps.signal?.throwIfAborted();
				if (typeof postGateTip === "object") return postGateTip;
				if (postGateTip !== tipSha) {
					return {
						code: "lane_changed_during_gate",
						message: `lane '${lane.laneKey}' changed during the gate (tested ${tipSha.slice(0, 12)}, current ${postGateTip?.slice(0, 12) ?? "missing"}); rerun land`,
					};
				}
				const postGateConflict = await checkHubLandChanges(deps, ctx.hubPath, changedSet);
				deps.signal?.throwIfAborted();
				if (postGateConflict) return postGateConflict;
			}
			const landingFacts = {
				laneKey: lane.laneKey,
				gate: args.gate === "on" ? ("passed" as const) : ("off" as const),
				changedPaths: changed.slice(0, EPOCH_CHANGED_PATHS_CAP),
				changedPathsTruncated: changed.length > EPOCH_CHANGED_PATHS_CAP,
			};
			const landingTransaction: LandingTransaction = {
				priorMainSha: mainShaNow,
				testedTipSha: tipSha,
				...landingFacts,
				lockToken: acquisition.token,
				stage: "ready_to_merge",
			};
			deps.signal?.throwIfAborted();
			await writeLandingTransaction(ctx.paths, landingTransaction, ctx.write);
			if (deps.signal?.aborted) {
				await clearLandingTransaction(ctx.paths);
				deps.signal.throwIfAborted();
			}
			// Move the named main ref with a compare-and-swap instead of `git merge` in whichever
			// branch happens to be checked out in the hub. A concurrent branch switch cannot redirect
			// this land to another branch, and a changed main ref makes update-ref fail without mutation.
			const update = await runGit(deps, ctx.topLevel, [
				"update-ref",
				`refs/heads/${ctx.mainBranch}`,
				tipSha,
				mainShaNow,
			]);
			if (update.code !== 0 || !completeGitOutput(update)) {
				const currentMain = await revParseBranch(deps, ctx.topLevel, ctx.mainBranch);
				if (typeof currentMain === "object") return currentMain;
				if (currentMain && currentMain !== tipSha) await clearLandingTransaction(ctx.paths);
				return gitError(`main ref changed or could not advance for lane '${lane.laneKey}' (G5)`, update);
			}
			const landedSha = await revParseBranch(deps, ctx.topLevel, ctx.mainBranch);
			if (typeof landedSha === "object") return landedSha;
			if (landedSha !== tipSha) {
				return {
					code: "git_error",
					message: `main resolved to ${landedSha?.slice(0, 12) ?? "missing"} after the guarded ref update; expected gated tip ${tipSha.slice(0, 12)}`,
				};
			}
			const epoch = await completeLanding(deps, ctx, landingTransaction, changed.length);
			if (typeof epoch !== "number") return epoch;
			return { code: "ok", epoch, mainSha: tipSha, ...landingFacts };
		} finally {
			await releaseIntegrationLock(ctx.paths, acquisition.token, { now: deps.now });
		}
	});
	if (result.code !== "ok")
		harnessLog.warn("worktree", "a lane landing was refused", { laneKey: args.laneKey, code: result.code });
	return result;
}
/** G8 uses both complete changes since the common base. Epochs describe only the latest land. */
export async function laneSyncRequirement(
	deps: WorktreeSyncEngineDeps,
	ctx: RepoIdentity,
	facts: LaneHead,
	policy: WorktreeSyncPolicy,
): Promise<
	| (Pick<LaneStatusEntry, "syncRequired" | "syncBlockedBy"> & { laneChanged?: string[] })
	| WorktreeSyncRefusal<"git_error">
> {
	if (!facts.worktreePresent) return { syncRequired: false, syncBlockedBy: "worktree_missing" };
	if (!facts.branchSha || facts.registrationStatus !== "active")
		return { syncRequired: false, syncBlockedBy: "lane_not_found" };
	if (facts.fresh || policy !== "overlap_mandatory")
		return { syncRequired: !facts.fresh && policy === "on_land_mandatory" };
	const base = commitFromOutput(await runGit(deps, ctx.topLevel, ["merge-base", ctx.mainSha, facts.branchSha]));
	if (typeof base !== "string") return base;
	if (base.length !== ctx.mainSha.length)
		return { code: "git_error", message: "inconsistent commit ID lengths in lane history" };
	const laneChanged = await changedPaths(deps, ctx.topLevel, `${base}..${facts.branchSha}`);
	if (!Array.isArray(laneChanged)) return laneChanged;
	const mainChanged = await changedPaths(deps, ctx.topLevel, `${base}..${ctx.mainSha}`);
	if (!Array.isArray(mainChanged)) return mainChanged;
	return { syncRequired: overlappingPaths(laneChanged, new Set(mainChanged)).length > 0, laneChanged };
}

export interface SyncStatusArgs {
	policy: WorktreeSyncPolicy;
}
/**
 * The deterministic full picture (the tool's `status` action): epoch, hub, lock, and per-lane
 * live facts with the policy derivation (stale / syncRequired / overlap). The `advice` line is
 * assembled from codes -- never model-generated -- so every agent reads the same situation the
 * same way.
 */
export async function buildSyncStatus(deps: WorktreeSyncEngineDeps, args: SyncStatusArgs): Promise<SyncStatusResult> {
	const ctx = await resolveRepoContext(deps);
	if ("code" in ctx) return ctx;
	const epochRecord = await readEpoch(ctx.paths);
	const epochNumber = epochRecord?.epoch ?? 0;
	const changedSet = new Set(epochRecord?.changedPaths ?? []);
	const changedTruncated = epochRecord?.changedPathsTruncated === true;
	const holder = await readLockHolder(ctx.paths);
	let hub: { path: string; clean: boolean } | undefined;
	if (ctx.hubPath) {
		const dirty = await dirtyPaths(deps, ctx.hubPath);
		if (!Array.isArray(dirty)) return dirty;
		hub = { path: ctx.hubPath, clean: dirty.length === 0 };
	}
	const lanes: LaneStatusEntry[] = [];
	for (const lane of await listLanes(ctx.paths)) {
		if (lane.status === "released") continue;
		const facts = await deriveLaneFacts(deps, ctx, lane);
		if ("code" in facts) return facts;
		const decision = await laneSyncRequirement(deps, ctx, facts, args.policy);
		if ("code" in decision) return decision;
		const laneChanged =
			decision.laneChanged ??
			(!decision.syncBlockedBy && facts.branchSha && (changedTruncated || changedSet.size)
				? await changedPaths(deps, ctx.topLevel, `${ctx.mainSha}...${facts.branchSha}`)
				: []);
		if (!Array.isArray(laneChanged)) return laneChanged;
		const overlap = changedTruncated ? laneChanged : overlappingPaths(laneChanged, changedSet);
		lanes.push({
			...facts,
			...(lane.goalId !== undefined ? { goalId: lane.goalId } : {}),
			...(lane.requirementId !== undefined ? { requirementId: lane.requirementId } : {}),
			...(lane.boundLaneId !== undefined ? { boundLaneId: lane.boundLaneId } : {}),
			stale: !facts.fresh,
			syncRequired: decision.syncRequired,
			...(decision.syncBlockedBy ? { syncBlockedBy: decision.syncBlockedBy } : {}),
			overlapWithLastLand: overlap.slice(0, 50),
		});
	}
	const unavailable = lanes.filter((lane) => lane.syncBlockedBy).map((lane) => lane.laneKey);
	const inRebase = lanes.filter((lane) => !lane.syncBlockedBy && lane.rebaseInProgress).map((lane) => lane.laneKey);
	const mustSync = lanes.filter((lane) => lane.syncRequired && !lane.rebaseInProgress).map((lane) => lane.laneKey);
	let advice: string | undefined;
	if (inRebase.length > 0) {
		advice = `lane(s) ${inRebase.join(", ")} have a rebase in progress: resolve conflicts and call continue (or abort_sync)`;
	} else if (mustSync.length > 0) {
		advice = `lane(s) ${mustSync.join(", ")} must rebase main (epoch ${epochNumber}${epochRecord?.landedLaneKey ? ` landed by ${epochRecord.landedLaneKey}` : ""}): call sync`;
	} else if (unavailable.length) {
		advice = `lane(s) ${unavailable.join(", ")} unavailable. Restore missing checkouts or branches and call reconcile`;
	} else if (holder) {
		advice = `integration lock held by pid ${holder.pid}${holder.laneKey ? ` (lane '${holder.laneKey}')` : ""}`;
	} else if (lanes.length > 0) {
		advice = lanes.some((lane) => lane.stale) ? "stale lanes must sync before landing" : "all lanes fresh";
	}
	return {
		code: "ok",
		mainBranch: ctx.mainBranch,
		mainSha: ctx.mainSha,
		epoch: epochNumber,
		...(hub ? { hub } : {}),
		lock: {
			held: holder !== undefined,
			...(holder ? { holder, holderAlive: judgeOwner(holder, deps) !== "dead" } : {}),
		},
		lanes,
		...(advice ? { advice } : {}),
	};
}
