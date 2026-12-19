/**
 * Host-side lifecycle of the worktree lane an in-process writing worker works in (see
 * worktree-sync/worker-lane.ts for what a lane is and when a worker gets one).
 *
 * - create: before a fresh writing worker is admitted, so its execution directory is the lane from the start
 *   and the immutable execution contract pins it (a restarted worker resumes in the same lane);
 * - bind: when the worker starts, the lane's registration records which worker owns it;
 * - report: when the worker ends, a claim finding names the lane and what it holds, so the parent looks there
 *   and not in the shared checkout;
 * - release: when the worker's persistent identity is retired (event-driven, never polled), the lane is
 *   released if, and only if, it is landed and clean. A lane holding work is kept and the parent is told.
 * - land: the land gate takes the lane to main and returns what is still open (`worktree-sync/lane-landing.ts`).
 *
 * A lane belongs to the one worker its registration is bound to. A review of that worker's result runs in the same lane,
 * because the work is there and nowhere else until it lands, and owns nothing in it: bind leaves the lane with its worker,
 * the report names no lane for the review, and the review's retirement releases nothing.
 *
 * A requested lane (`create(cwd, "worktree")`) is made whether or not worktree-sync is on by default; the caller refuses a
 * requested start that gets none, and never runs it shared.
 *
 * An explicit handoff must acquire the source's current binding before the successor can run in its lane.
 * An ordinary bind is best-effort. Release returns its outcome and throws on retryable failures.
 */

import { randomUUID } from "node:crypto";
import { relative, resolve } from "node:path";
import type { WorkerHostFinding } from "../../kernel/autonomy-contracts.ts";
import type { ExecutionContext } from "../../kernel/index.ts";
import { pathContains } from "../../kernel/utils/paths.ts";
import { hostFinding } from "../autonomy/host-findings.ts";
import type {
	OrchestrationProfile,
	WorkerExecutionContract,
	WorkerProfileExecutionContract,
} from "../orchestration/contracts.ts";
import { parseWorkerExecutionContract } from "../orchestration/worker-execution-contract.ts";
import { quotedSpan } from "../util/bounded-line.ts";
import type { ReleaseOutcome } from "../util/resource-release.ts";
import type { AbortSyncResult, SyncLaneResult } from "../worktree-sync/codes.ts";
import {
	abortSync as abortLaneSync,
	landLane,
	syncLane as syncLaneEngine,
	type WorktreeSyncEngineDeps,
} from "../worktree-sync/git-engine.ts";
import { laneTipContained } from "../worktree-sync/lane-containment.ts";
import { type LaneLanding, landingOutcome } from "../worktree-sync/lane-landing.ts";
import { ownerConflicts } from "../worktree-sync/lane-ownership.ts";
import {
	bindWorkerLaneByPath,
	boundLaneRepositoryKey,
	canonical,
	createWorkerLane,
	describeWorkerLane,
	discardUnusedWorkerLane,
	findLaneByDirectory,
	findLaneCheckout,
	isUnderLaneRoot,
	laneWorktreeOf,
	nativeRealPath,
	readLaneSource,
	registeredLinkedLane,
	releaseWorkerLane,
	repositoryKeyAt,
	type WorkerLaneCreation,
} from "../worktree-sync/worker-lane.ts";
import type { ParentWriteOrigin } from "./parent-execution-context.ts";
import { sameWorkerApartFromPlace } from "./worker-authority-resolver.ts";
import type { WorkerDelegationRequest } from "./worker-delegation-request.ts";
import type { WorkerLaneMove } from "./worker-parent-ceiling.ts";

export interface WorkerLaneIsolationDeps {
	/** Engine deps rooted at `cwd`; undefined only when no engine can be built. */
	engineDeps(cwd: string): WorktreeSyncEngineDeps | undefined;
	/** Whether a fresh writing worker gets a lane when its request does not ask for one (worktree-sync is enabled). */
	isolateByDefault(): boolean;
	/** Tell the parent session about a lane that was kept because it holds work, as a write of the worker's attempt. */
	notifyParent(text: string, origin?: ParentWriteOrigin): void;
	warn(message: string): void;
}

/** Reasons a worker stays in the shared checkout that are expected conditions of the checkout, not failures. */
const EXPECTED_SHARED_REASONS: ReadonlySet<string> = new Set([
	"not_a_git_repo",
	"not_on_main",
	"checkout_dirty",
	"dependencies_installed_in_checkout",
]);

/**
 * Binding answers that leave the lane with its owner: the worker now owns it, already did, or another worker does (the one
 * arriving reviews that worker's result there).
 */
const LANE_KEPT_BY_BIND: ReadonlySet<string> = new Set(["bound", "already_bound", "binding_conflict"]);

/** Lane release refusals a later retry may not meet. */
const RETRYABLE_LANE_RELEASE_CODES: ReadonlySet<string> = new Set([
	"git_error",
	"default_branch_unresolved",
	"repository_checkout_unavailable",
]);

/** Whether `target` is `base` or inside it by path text, or else by real path when both are resolvable. */
function placedWithin(base: string, target: string): boolean {
	if (pathContains(base, target)) return true;
	const [realBase, realTarget] = [nativeRealPath(base), nativeRealPath(target)];
	return realBase !== undefined && realTarget !== undefined && pathContains(realBase, realTarget);
}

/**
 * The path `entry` names inside the lane at `laneRoot` when it lies under `root`, the top of the checkout the lane was made
 * from: the same place in the lane. A relative `entry` is stated against `base` (`root` unless given). Places are compared
 * by path text first, then, when the text places it in neither, by real path (`nativeRealPath`), so a path spelled through a
 * symlink, or a Windows 8.3 short name (`RUNNER~1`), to the checkout or the lane keeps its place; a path whose real path is not resolvable keeps the text answer. A
 * path already inside the lane, or outside `root`, is returned unchanged. Every move of a worker into its lane uses this
 * one translation: a saved contract, a request's write paths, the grants derived from them and the parent's ceiling.
 */
export function relocatedInto(root: string, laneRoot: string, entry: string, base = root): string {
	const resolved = resolve(base, entry);
	if (pathContains(laneRoot, resolved)) return resolved;
	if (pathContains(root, resolved)) return resolve(laneRoot, relative(root, resolved));
	if (placedWithin(laneRoot, resolved)) return resolved;
	const [top, real] = [nativeRealPath(root), nativeRealPath(resolved)];
	return top !== undefined && real !== undefined && pathContains(top, real)
		? resolve(laneRoot, relative(top, real))
		: entry;
}

/** Where a worker is placed in a lane (`WorkerLaneIsolation.placementAt`). */
export interface WorkerLanePlacementAt {
	readonly laneRoot: string;
	/** The top of the checkout the lane was made from: the root request and contract paths are moved from. */
	readonly checkout: string;
	/** The directory the worker works in: the session directory's place in the lane. */
	readonly directory: string;
}

/** The lane directory's engine deps and lane key; undefined when `cwd` is not a lane. */
interface LaneAt {
	readonly engine: WorktreeSyncEngineDeps;
	readonly laneKey: string;
	readonly worktreePath: string;
}

/**
 * Where a worker started from `sessionCwd` is placed in the lane at `laneRoot` made from `checkout`: the session's place
 * relative to the checkout's top, as `relocatedInto` moves a path (a session in repo/sub works in lane/sub). A session at
 * the checkout's top, or outside it, works at the lane's root.
 */
function placementIn(laneRoot: string, checkout: string, sessionCwd: string): WorkerLanePlacementAt {
	const moved = relocatedInto(checkout, laneRoot, sessionCwd);
	return { laneRoot, checkout, directory: moved === sessionCwd ? laneRoot : moved };
}

export class WorkerLaneIsolation {
	private readonly deps: WorkerLaneIsolationDeps;
	/**
	 * The checkout each lane placed in this process moves the session's paths from, by the lane's real root read while
	 * the lane exists (`sourceKey`): the resolution that placed the worker (`placementAt`), which `laneOf` places a parent's
	 * ceiling by before it reads the lane's registration. A placement that resolves no checkout removes the entry, and so
	 * does the lane's discard or release.
	 */
	private readonly laneSources = new Map<string, { readonly laneRoot: string; readonly checkout: string }>();

	constructor(deps: WorkerLaneIsolationDeps) {
		this.deps = deps;
	}

	/**
	 * A lane for a fresh writing worker whose task directory is `cwd`. Without a `requested` lane it is made only when
	 * worktree-sync is on by default. When no lane is made the answer says why, in words the caller can pass on: a worker
	 * that did not ask for a lane stays in the shared checkout, and a start that asked for one is refused with the reason.
	 * An unexpected reason (a git error, the lane ceiling) is warned.
	 */
	async create(cwd: string, requested?: "worktree"): Promise<WorkerLaneCreation> {
		if (requested !== "worktree" && !this.deps.isolateByDefault())
			return { kind: "shared", reason: "isolation_off", message: "worktree lanes are off for workers here" };
		const engine = this.deps.engineDeps(cwd);
		if (!engine)
			return { kind: "shared", reason: "no_engine", message: "worktree lanes are not available in this session" };
		let created: WorkerLaneCreation;
		try {
			created = await createWorkerLane(engine, `worker:${randomUUID()}`);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.deps.warn(`Worker lane isolation unavailable: ${message}`);
			return { kind: "shared", reason: "git_error", message };
		}
		if (created.kind === "isolated") return created;
		if (!EXPECTED_SHARED_REASONS.has(created.reason)) {
			this.deps.warn(
				`Worker lane isolation unavailable [${created.reason}]: ${created.message}. The worker runs in the shared checkout.`,
			);
		}
		return created;
	}

	/**
	 * Remove the lane at `worktreePath` when no worker ever used it (the worker could not be moved into it, or its
	 * start was refused), so a failed start leaves no lane behind. A lane bound to a worker is never removed here.
	 */
	async discard(worktreePath: string): Promise<void> {
		const engine = this.laneEngine(worktreePath);
		if (!engine) return;
		try {
			const key = this.sourceKey(engine, worktreePath);
			const root = (await this.laneAt(worktreePath, engine))?.worktreePath;
			if (!root) return;
			const discarded = await discardUnusedWorkerLane(engine, root);
			if (discarded.code === "released" || discarded.code === "lane_not_found") {
				if (key) this.laneSources.delete(key);
			} else if (discarded.code !== "lane_in_use") {
				this.deps.warn(
					`Unused worker lane '${discarded.laneKey ?? worktreePath}' was not removed: [${discarded.code}] ${discarded.message ?? ""}`,
				);
			}
		} catch (error) {
			this.deps.warn(`Unused worker lane removal failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/**
	 * Lands the lane at `cwd` through the land gate (its gate per the owner's settings) and returns what is still open.
	 * `undefined` when `cwd` is no lane. Engine errors propagate to the caller.
	 */
	async land(
		cwd: string,
		gate: { readonly mode: "on" | "off"; readonly command?: string },
	): Promise<LaneLanding | undefined> {
		const found = await this.laneAt(cwd);
		if (!found) return undefined;
		const result = await landLane(found.engine, {
			laneKey: found.laneKey,
			gate: gate.mode,
			...(gate.command ? { gateCommand: gate.command } : {}),
		});
		return landingOutcome(found.laneKey, result);
	}

	/**
	 * Rebases main into the lane at `cwd` (the engine's sync). A conflict leaves the rebase in progress: `abortSync` returns the
	 * lane to its tip before the sync. `undefined` when `cwd` is no lane.
	 */
	async sync(cwd: string): Promise<SyncLaneResult | undefined> {
		const found = await this.laneAt(cwd);
		return found ? syncLaneEngine(found.engine, { laneKey: found.laneKey }) : undefined;
	}

	/** Aborts the sync in progress in the lane at `cwd`. `undefined` when `cwd` is no lane. */
	async abortSync(cwd: string): Promise<AbortSyncResult | undefined> {
		const found = await this.laneAt(cwd);
		return found ? abortLaneSync(found.engine, { laneKey: found.laneKey }) : undefined;
	}

	/**
	 * Whether the lane at `cwd` has its tip in main, or in the lane at `into` when given. Read-only. A tip main contains has
	 * landed; `undefined` when `cwd` (or `into`) is no lane. Only a lane the land gate reported stale is asked this: a clean
	 * lane with no commits also has its tip in main, and that does not mean it has landed anything.
	 */
	async tipContained(cwd: string, into?: string): Promise<boolean | undefined> {
		const found = await this.laneAt(cwd);
		if (!found) return undefined;
		let intoLaneKey: string | undefined;
		if (into !== undefined) {
			const other = await this.laneAt(into);
			if (!other) return undefined;
			intoLaneKey = other.laneKey;
		}
		return laneTipContained(found.engine, {
			laneKey: found.laneKey,
			...(intoLaneKey !== undefined ? { intoLaneKey } : {}),
		});
	}

	/** Whether `directory` is the lane's worktree or inside it. */
	isInsideLane(worktreePath: string, directory: string): boolean {
		return pathContains(worktreePath, directory);
	}

	/**
	 * Whether the admission redone for the lane compiled the worker the first admission chose: the lane changes where the
	 * worker works and nothing else about it.
	 */
	carriesSameWorker(shared: OrchestrationProfile, inLane: OrchestrationProfile): boolean {
		return sameWorkerApartFromPlace(shared, inLane);
	}

	/** The key of the lane at `cwd`; undefined when `cwd` is not a lane. */
	async laneKeyAt(cwd: string): Promise<string | undefined> {
		return (await this.laneAt(cwd))?.laneKey;
	}

	private laneEngine(cwd: string): WorktreeSyncEngineDeps | undefined {
		const engine = this.deps.engineDeps(cwd);
		return engine && isUnderLaneRoot(engine, cwd) ? engine : undefined;
	}

	/** The engine deps and key of the lane at `cwd`; undefined when `cwd` is not a lane. */
	private async laneAt(cwd: string, engine = this.laneEngine(cwd)): Promise<LaneAt | undefined> {
		if (!engine) return undefined;
		const lane = await findLaneByDirectory(engine, cwd);
		return lane ? { engine, laneKey: lane.laneKey, worktreePath: lane.worktreePath } : undefined;
	}

	/** Locate the lane in the configured layout. Callers choose whether to verify its live registration. */
	private layoutRoot(directory: string, engine = this.deps.engineDeps(directory)): string | undefined {
		return engine && laneWorktreeOf(engine, directory);
	}

	/** The key of the lane `directory` lies in among `laneSources`: its real root, read while the lane exists. */
	private sourceKey(engine: WorktreeSyncEngineDeps, directory: string): string | undefined {
		const laneRoot = this.layoutRoot(directory, engine);
		return laneRoot && canonical(laneRoot);
	}

	/**
	 * Where a worker started from `sessionCwd` is placed in the lane `directory` lies in (`placementIn`), from the lane's
	 * registration: its root and the checkout the session's paths move from (`findLaneCheckout`). Undefined when
	 * `directory` is in no lane or no checkout is known: the worker is then not moved into the lane.
	 */
	async placementAt(directory: string, sessionCwd: string): Promise<WorkerLanePlacementAt | undefined> {
		const engine = this.deps.engineDeps(directory);
		const key = engine && this.sourceKey(engine, directory);
		if (!engine || !key) return undefined;
		const found = await findLaneCheckout(engine, directory, sessionCwd);
		if (!found?.checkout) {
			this.laneSources.delete(key);
			return undefined;
		}
		this.laneSources.set(key, { laneRoot: found.lane.worktreePath, checkout: found.checkout });
		return placementIn(found.lane.worktreePath, found.checkout, sessionCwd);
	}

	/**
	 * A request moved into the lane `laneDirectory` lies in (`placementAt`): its execution context, at the session
	 * directory's place in the lane (at `laneDirectory` itself when `keepDirectory`, a prior worker's own directory), and its
	 * paths relocated relative to the checkout's top (`relocateRequest`). Throws when the lane or its checkout cannot be
	 * resolved: the request is then not moved, and its caller keeps the shared checkout or refuses the start.
	 */
	async placeRequest(
		request: Pick<WorkerDelegationRequest, "authority" | "savedIntent">,
		sessionCwd: string,
		laneDirectory: string,
		contextFor: (directory: string) => Promise<ExecutionContext>,
		keepDirectory = false,
	): Promise<Pick<WorkerDelegationRequest, "authority" | "savedIntent" | "executionContext">> {
		const placed = await this.placementAt(laneDirectory, sessionCwd);
		if (!placed) throw new Error("the lane, or the checkout it was made from, cannot be resolved");
		const executionContext = await contextFor(keepDirectory ? laneDirectory : placed.directory);
		const moved = this.relocateRequest(request, placed.checkout, executionContext, placed.laneRoot, sessionCwd);
		return { executionContext, ...moved };
	}

	/** The authoritative lane root for a directory in that lane; undefined when the registration cannot be resolved. */
	async laneRootAt(cwd: string): Promise<string | undefined> {
		return (await this.laneAt(cwd))?.worktreePath;
	}

	/**
	 * The mover of the session's paths into the lane `directory` lies in, which places a worker's parent ceiling
	 * (`relocatedInto`, a path keeps its place relative to the checkout's top); none to make for a session working in that
	 * lane itself. Synchronous, no git. The checkout is the one `placementAt` resolved when this process placed the worker,
	 * else the lane's registration read now (`readLaneSource`, with the same fallback to the session's own checkout) and kept
	 * as the lane's source: a worker resumed after a restart, whose plan is built before anything in this process placed its
	 * lane, is held by the same placement. Undefined when `directory` is in no lane;
	 * `unplaced` with the cause when no checkout is known.
	 */
	laneOf(directory: string, sessionCwd: string): WorkerLaneMove | undefined {
		const laneRoot = this.layoutRoot(directory);
		if (!laneRoot) return undefined;
		if (placedWithin(laneRoot, sessionCwd)) return (entry) => entry;
		const key = canonical(laneRoot);
		const cached = this.laneSources.get(key);
		const source = cached ?? readLaneSource(laneRoot, sessionCwd);
		// The registration read stands for the lane as a placement's would, until the lane's next placement, failure or release.
		if (!cached && !("unplaced" in source)) this.laneSources.set(key, source);
		return "unplaced" in source ? source : (entry) => relocatedInto(source.checkout, source.laneRoot, entry);
	}

	/** A goal's authority needs the current registration, never the cached placement of a retired lane. */
	goalLaneOf(directory: string, sessionCwd: string): WorkerLaneMove | undefined {
		const laneRoot = this.layoutRoot(directory);
		if (!laneRoot)
			return placedWithin(sessionCwd, directory)
				? undefined
				: { unplaced: "the worker's goal checkout is not a registered lane" };
		const source = readLaneSource(laneRoot, sessionCwd);
		if ("unplaced" in source) return source;
		const move = placedWithin(laneRoot, sessionCwd)
			? (entry: string) => entry
			: (entry: string) => relocatedInto(source.checkout, source.laneRoot, entry);
		return placedWithin(source.laneRoot, move(sessionCwd))
			? move
			: { unplaced: "the goal's project is not the lane's registered source checkout" };
	}

	/** Whether `directory` lies in the area lane worktrees are created in (a cheap check, no git). */
	isLaneDirectory(directory: string): boolean {
		return this.laneEngine(directory) !== undefined;
	}

	/**
	 * A request's workspace path, granted write paths and saved intent, moved into the lane `context` names. Every path keeps
	 * its place relative to `root`, the top of the checkout the lane was made from (`placementAt`), so a path under the
	 * session's subdirectory lands under the same subdirectory of the lane. A relative request path is stated against `base`,
	 * the session directory the request resolves it from (`root` unless given); a saved contract's against its own directory.
	 * `laneRoot` stays the same even when `context.cwd` is a nested workspace inside the lane. Returns only the fields the
	 * request carries, so a caller spreads it over the request.
	 */
	relocateRequest(
		request: Pick<WorkerDelegationRequest, "authority" | "savedIntent">,
		root: string,
		context: ExecutionContext,
		laneRoot = context.cwd,
		base = root,
	): Pick<WorkerDelegationRequest, "authority" | "savedIntent"> {
		const path = request.authority?.path;
		const readPaths = request.authority?.readPaths;
		const writePaths = request.authority?.writePaths;
		return {
			...(request.authority && (path !== undefined || readPaths !== undefined || writePaths !== undefined)
				? {
						authority: {
							...request.authority,
							...(path !== undefined ? { path: relocatedInto(root, laneRoot, path, base) } : {}),
							...(readPaths !== undefined
								? { readPaths: readPaths.map((entry) => relocatedInto(root, laneRoot, entry, base)) }
								: {}),
							...(writePaths !== undefined
								? { writePaths: writePaths.map((entry) => relocatedInto(root, laneRoot, entry, base)) }
								: {}),
						},
					}
				: {}),
			...(request.savedIntent
				? {
						savedIntent: {
							...request.savedIntent,
							executionContract: this.relocateContract(
								request.savedIntent.executionContract,
								context,
								root,
								laneRoot,
							),
						},
					}
				: {}),
		};
	}

	/**
	 * Translate an admitted workspace into the lane the host created for it, preserving all other grants: each path keeps
	 * its place relative to `root`, the top of the checkout the lane at `laneRoot` was made from.
	 */
	relocateContract(
		contract: WorkerExecutionContract,
		context: ExecutionContext,
		root: string,
		laneRoot: string,
	): WorkerExecutionContract {
		const original = contract.worker.authority.cwd;
		if (!original || !this.isLaneDirectory(context.cwd))
			throw new Error("Worker lane relocation lacks a managed destination.");
		const translate = (entry: string): string => relocatedInto(root, laneRoot, entry, original);
		const move = (profile: WorkerProfileExecutionContract): WorkerProfileExecutionContract => {
			const cwd = profile.authority.cwd;
			if (!cwd || translate(cwd) === cwd) return profile;
			return {
				...profile,
				profile: {
					...profile.profile,
					workspacePath: translate(cwd),
					...(profile.profile.readPaths ? { readPaths: profile.profile.readPaths.map(translate) } : {}),
					...(profile.profile.writePaths ? { writePaths: profile.profile.writePaths.map(translate) } : {}),
				},
				authority: {
					...profile.authority,
					cwd: translate(cwd),
					readPaths: profile.authority.readPaths.map(translate),
					writePaths: profile.authority.writePaths.map(translate),
					deniedPaths: [
						...new Set([...profile.authority.deniedPaths, ...profile.authority.deniedPaths.map(translate)]),
					],
				},
				executionContext: { ...context, cwd: translate(cwd) },
			};
		};
		return parseWorkerExecutionContract({
			...contract,
			worker: move(contract.worker),
			...(contract.verifier ? { verifier: move(contract.verifier) } : {}),
		});
	}

	/** The repository `directory` belongs to, as a comparable key (undefined when it is not in one). */
	async repositoryKey(directory: string): Promise<string | undefined> {
		const engine = this.deps.engineDeps(directory);
		if (!engine) return undefined;
		try {
			return await repositoryKeyAt(engine, directory);
		} catch {
			return undefined;
		}
	}

	/**
	 * The repository the lane at `directory` was made from, when the lane's registration is bound to worker
	 * `agentId`; undefined for any other lane, so matching can never cross lanes between workers.
	 */
	async boundLaneRepositoryKey(directory: string, agentId: string): Promise<string | undefined> {
		const engine = this.laneEngine(directory);
		if (!engine) return undefined;
		try {
			const laneRoot = (await this.laneAt(directory, engine))?.worktreePath;
			return laneRoot ? await boundLaneRepositoryKey(engine, laneRoot, agentId) : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * Record `agentId` as the owner of the lane at `cwd`, when `cwd` is a lane no worker owns yet. A lane bound to another
	 * worker stays that worker's: the one arriving reviews the work in it and takes nothing over.
	 */
	async bind(cwd: string, agentId: string): Promise<void> {
		const engine = this.laneEngine(cwd);
		if (!engine) return;
		try {
			const bound = await bindWorkerLaneByPath(engine, cwd, agentId);
			if (bound && !LANE_KEPT_BY_BIND.has(bound.code)) {
				this.deps.warn(`Worker ${agentId}'s worktree lane '${bound.laneKey}' could not be bound: [${bound.code}].`);
			}
		} catch (error) {
			this.deps.warn(`Worker lane bind failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/** Check the registered owner before stopping the source. Recovery may find its reserved successor already bound. */
	async assertTransferOwner(cwd: string, sourceAgentId: string, reservedSuccessor?: string): Promise<void> {
		const engine = await this.transferEngine(cwd);
		if (!engine) return;
		const lane = await findLaneByDirectory(engine, cwd);
		if (
			!lane ||
			ownerConflicts(engine, lane) ||
			!lane.boundLaneId ||
			(lane.boundLaneId !== sourceAgentId && lane.boundLaneId !== reservedSuccessor)
		)
			throw new Error(`Cannot hand off ${cwd}: the source has no transferable worker binding.`);
	}

	private async transferEngine(cwd: string): Promise<WorktreeSyncEngineDeps | undefined> {
		const engine = this.deps.engineDeps(cwd);
		if (!engine) throw new Error("Cannot resolve the worktree engine for the worker handoff.");
		if (isUnderLaneRoot(engine, cwd)) return engine;
		const lane = await registeredLinkedLane(cwd);
		if (lane) throw new Error(`Cannot hand off lane '${lane.laneKey}' outside the configured worktree root.`);
		return undefined;
	}

	/** Keep the existing checkout and replace its worker binding before admitting the successor. */
	async transfer(cwd: string, sourceAgentId: string, successorAgentId: string): Promise<void> {
		const engine = await this.transferEngine(cwd);
		if (!engine) return;
		const bound = await bindWorkerLaneByPath(engine, cwd, successorAgentId, sourceAgentId);
		if (bound?.code === "bound" || bound?.code === "already_bound") return;
		throw new Error(
			`Cannot transfer worker ${sourceAgentId}'s worktree in ${cwd}: ${bound?.message ?? bound?.code ?? "lane not found"}.`,
		);
	}

	/**
	 * The claim finding for worker `agentId` when it worked in its lane and left changes there; `undefined` when `cwd` is
	 * not a lane, the lane holds nothing, or the lane is another worker's (the changes in it are that worker's, and its own
	 * claim names them). Bounded to fit a claim blocker.
	 */
	async claimFinding(cwd: string, agentId: string): Promise<WorkerHostFinding | undefined> {
		const engine = this.laneEngine(cwd);
		if (!engine) return undefined;
		try {
			const laneRoot = (await this.laneAt(cwd, engine))?.worktreePath;
			if (!laneRoot) return undefined;
			const state = await describeWorkerLane(engine, laneRoot);
			if (!state || (state.boundLaneId !== undefined && state.boundLaneId !== agentId)) return undefined;
			if (!state.facts.dirty && state.facts.aheadOfMain === 0) return undefined;
			const holds = [
				...(state.facts.dirty ? ["uncommitted changes"] : []),
				...(state.facts.aheadOfMain > 0 ? [`${state.facts.aheadOfMain} commit(s) ahead of main`] : []),
			].join(" and ");
			const text = `this worker worked in its own worktree lane '${state.laneKey}' (${quotedSpan(state.worktreePath)}, branch ${state.branch}), not the shared checkout; its changes are there: ${holds}. Review with worktree_sync git_diff laneKey=${state.laneKey}; integrate with git_add and git_commit (laneKey), sync, then land; release_lane when done.`;
			// Never cut inside the quoted lane key or the quoted lane path; the kept tail starts at a path separator when one
			// is in reach.
			return hostFinding("lane", text);
		} catch (error) {
			this.deps.warn(`Worker lane report failed: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	}

	/**
	 * The worker `agentId` was retired: release the lane at `cwd` if (and only if) nothing would be lost. A lane that
	 * is gone (or none) is released. A lane holding work is kept for the parent, who is told (abandoned to its
	 * `release_lane`). A lane bound to another worker is that worker's and is superseded here without a word: `agentId`
	 * reviewed the work in it, or its own lane is long gone and the directory holds a later one. A lane owned by another live
	 * session is superseded and warned. Anything else (a git error, an unavailable checkout, a throw) rejects, so the caller
	 * retains and retries the release.
	 */
	async release(cwd: string, agentId: string, attemptId: string): Promise<ReleaseOutcome> {
		const engine = this.laneEngine(cwd);
		if (!engine) return { kind: "released" };
		const key = this.sourceKey(engine, cwd);
		const laneRoot = (await this.laneAt(cwd, engine))?.worktreePath;
		const released = laneRoot ? await releaseWorkerLane(engine, laneRoot, agentId) : undefined;
		if (!released || released.code === "released" || released.code === "lane_not_found") {
			if (key) this.laneSources.delete(key);
			return { kind: "released" };
		}
		if (released.code === "lane_unlanded_work") {
			const cause = released.message ?? "it holds work";
			this.deps.notifyParent(
				`Worker ${agentId} was retired and its worktree lane '${released.laneKey}' was kept: ${cause}`,
				{ attemptId },
			);
			return {
				kind: "abandoned",
				cause,
				reaper: `the parent's worktree_sync release_lane laneKey=${released.laneKey}`,
			};
		}
		const detail = `Retired worker ${agentId}'s worktree lane '${released.laneKey}' was not released: [${released.code}]${released.message ? ` ${released.message}` : ""}`;
		if (released.code === "lane_bound_elsewhere") return { kind: "superseded", detail };
		if (released.code === "lane_owner_conflict") {
			this.deps.warn(detail);
			return { kind: "superseded", detail };
		}
		// A git failure, an unresolved default branch or an unavailable checkout may pass: the caller retries.
		if (RETRYABLE_LANE_RELEASE_CODES.has(released.code)) throw new Error(detail);
		// Anything else (the lane's repository is no longer one) no retry can change: the lane registry's reconcile owns it.
		this.deps.warn(detail);
		return { kind: "abandoned", cause: detail, reaper: "worktree_sync reconcile" };
	}
}
