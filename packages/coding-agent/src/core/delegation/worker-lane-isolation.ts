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

export type IsolatedWorkerLane = Extract<WorkerLaneCreation, { kind: "isolated" }>;
export type WorkerLaneReleaseOutcome =
	| Exclude<ReleaseOutcome, { kind: "abandoned" }>
	| { readonly kind: "abandoned"; readonly cause: string; readonly reaper: string; readonly laneKey?: string };

/** Format a kept worktree lane outcome for inline display in a `delegate retire` result. */
export function formatRetiredLaneOutcome(
	agentId: string,
	outcome: WorkerLaneReleaseOutcome | undefined,
): string | undefined {
	if (outcome?.kind !== "abandoned") return undefined;
	const lane = outcome.laneKey ? `'${outcome.laneKey}'` : "for this worker";
	return `Worktree lane ${lane} was kept after retiring ${agentId}: ${outcome.cause} (${outcome.reaper}).`;
}

export interface WorkerLaneIsolationDeps {
	/** Engine deps rooted at `cwd`; undefined only when no engine can be built. */
	engineDeps(cwd: string): WorktreeSyncEngineDeps | undefined;
	/** Whether a fresh writing worker gets a lane when its request does not ask for one (worktree-sync is enabled). */
	isolateByDefault(): boolean;
	/** Tell the parent session about a lane as a write of its worker's attempt. */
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
/** Binding result leaving the lane with its owner (now owned, already owned, or owned by another worker). */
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
/** Relocate `entry` under `root` into `laneRoot` (text first, then `nativeRealPath` for symlinks/8.3 paths). */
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
/** Place `sessionCwd` inside `laneRoot` relative to `checkout` (or at `laneRoot` if at/outside top). */
function placementIn(laneRoot: string, checkout: string, sessionCwd: string): WorkerLanePlacementAt {
	const moved = relocatedInto(checkout, laneRoot, sessionCwd);
	return { laneRoot, checkout, directory: moved === sessionCwd ? laneRoot : moved };
}

export class WorkerLaneIsolation {
	private readonly deps: WorkerLaneIsolationDeps;
	/** Checkout each live lane moves session paths from, keyed by real root (`sourceKey`). */
	private readonly laneSources = new Map<string, { readonly laneRoot: string; readonly checkout: string }>();
	constructor(deps: WorkerLaneIsolationDeps) {
		this.deps = deps;
	}
	/** Create a lane for a fresh writing worker at `cwd` (implicit only when default isolation is on); explains refusal. */
	async create(cwd: string, requested?: "worktree"): Promise<WorkerLaneCreation> {
		if (requested !== "worktree" && !this.deps.isolateByDefault())
			return { kind: "shared", reason: "isolation_off", message: "worktree lanes are off for workers here" };
		const engine = this.deps.engineDeps(cwd);
		if (!engine)
			return { kind: "shared", reason: "no_engine", message: "worktree lanes are not available in this session" };
		let created: WorkerLaneCreation;
		try {
			created = await createWorkerLane(engine, `worker:${randomUUID()}`, {
				snapshotDependencies: requested === "worktree",
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.deps.warn(`Worker lane isolation unavailable: ${message}`);
			return { kind: "shared", reason: "git_error", message };
		}
		if (created.kind === "isolated") return created;
		if (!EXPECTED_SHARED_REASONS.has(created.reason)) {
			this.deps.warn(
				`Worker lane isolation unavailable [${created.reason}]: ${created.message}.${requested === "worktree" ? " The explicit worktree request is refused." : " The worker runs in the shared checkout."}`,
			);
		}
		return created;
	}
	/** A prepared lane may still be discarded. Only the admitted attempt owns a build notice. */
	notifyBuildRequired(lane: IsolatedWorkerLane, attemptId: string): void {
		if (!lane.buildRequired?.length) return;
		const notice = `Isolated lane ${quotedSpan(lane.laneKey)} needs the repository's normal authorized build before commands that use generated workspace outputs. Missing paths are diagnostic data ${JSON.stringify(lane.buildRequired.map((path) => path.slice(0, 256)))}. Build in that lane before invoking the affected commands.`;
		try {
			this.deps.notifyParent(notice, { attemptId });
		} catch {
			// A failed notice must preserve the valid lane and its structured build requirements.
			try {
				this.deps.warn(notice);
			} catch {}
		}
	}
	/** Remove an unused lane created for a failed start; never removes a lane bound to a worker. */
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
	/** Land the lane at `cwd` via the land gate; returns remaining items or `undefined` if not a lane. */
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
	/** Rebase main into the lane at `cwd` (`abortSync` unwinds conflicts); `undefined` if not a lane. */
	async sync(cwd: string): Promise<SyncLaneResult | undefined> {
		const found = await this.laneAt(cwd);
		return found ? syncLaneEngine(found.engine, { laneKey: found.laneKey }) : undefined;
	}
	/** Aborts the sync in progress in the lane at `cwd`. `undefined` when `cwd` is no lane. */
	async abortSync(cwd: string): Promise<AbortSyncResult | undefined> {
		const found = await this.laneAt(cwd);
		return found ? abortLaneSync(found.engine, { laneKey: found.laneKey }) : undefined;
	}
	/** Read-only check whether lane `cwd`'s tip is in main (or lane `into`); call only on stale-reported lanes. */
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
	/** True when admission redone for the lane matches the worker chosen before isolation. */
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
	/** Resolve `sessionCwd`'s placement inside the lane containing `directory`; `undefined` if no lane/checkout. */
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
	/** Move a request into the lane containing `laneDirectory` (`keepDirectory` keeps prior dir); throws if unresolved. */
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
	/** Sync mover for placing a parent ceiling into `directory`'s lane (cached source or registration); `undefined` if none. */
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
	/** Relocate request workspace, write paths, and saved intent into `context`'s lane relative to `root`. */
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
	/** Translate an admitted workspace into `laneRoot` relative to `root`, preserving all other grants. */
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
	/** Source repo of the lane at `directory` if bound to `agentId`; `undefined` for any other lane. */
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
	/** Bind unowned lane at `cwd` to `agentId`; leaves lanes bound to another worker untouched. */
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
	/** Bounded claim finding for unlanded changes in `agentId`'s own lane; `undefined` otherwise. */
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
			// The bounded handoff keeps the lane key at the front and actionable steps at the end.
			const review = state.facts.dirty
				? `Use worktree_sync git_diff laneKey=${state.laneKey} to review unstaged edits.`
				: "Review the lane commits before landing.";
			const commit = state.facts.dirty
				? "Clean index + reviewed tracked edits: git_commit(paths). Else review, git_add, git_commit. "
				: "";
			const text = `this worker worked in its own worktree lane '${state.laneKey}'. ${review} ${quotedSpan(state.worktreePath)}, branch ${state.branch}, its changes are there: ${holds}. Pass laneKey on each action. ${commit}Sync if stale, then land.`;
			return hostFinding("lane", text);
		} catch (error) {
			this.deps.warn(`Worker lane report failed: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	}
	/** Release `agentId`'s retired lane only if clean; keep dirty lanes as `abandoned`, skip others as `superseded`, reject errors. */
	async release(
		cwd: string,
		agentId: string,
		attemptId: string,
		options?: { notifyParent?: boolean },
	): Promise<WorkerLaneReleaseOutcome> {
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
			if (options?.notifyParent !== false) {
				this.deps.notifyParent(
					`Worker ${agentId} was retired and its worktree lane '${released.laneKey}' was kept: ${cause}`,
					{ attemptId },
				);
			}
			return {
				kind: "abandoned",
				cause,
				reaper: `the parent's worktree_sync release_lane laneKey=${released.laneKey}`,
				laneKey: released.laneKey,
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
