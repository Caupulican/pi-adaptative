import { isAbsolute, relative, sep } from "node:path";
import { type Static, Type } from "typebox";
import { workerAuthorIdentity } from "../autonomy/worker-git-identity.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { takeStatusRecords } from "../objective-execution/repo-delivery-fingerprint.ts";
import type { ResolvedWorktreeSyncSettings } from "../settings/settings-schema.ts";
import type { ExecResult } from "../util/exec.ts";
import type { ConflictWorklist, SyncStatus } from "../worktree-sync/codes.ts";
import {
	abortSync,
	buildSyncStatus,
	continueSync,
	createLane,
	landLane,
	reconcile,
	releaseLane,
	resolveRepoContext,
	syncLane,
	type WorktreeSyncEngineDeps,
} from "../worktree-sync/git-engine.ts";
import { resolveLaneMutationPath } from "../worktree-sync/lane-gate.ts";
import { readLane } from "../worktree-sync/store.ts";

/**
 * `worktree_sync` -- the ENTIRE agent-facing surface of the worktree-per-lane workflow: a closed
 * action set over the engine (`core/worktree-sync/git-engine.ts`) so agents never improvise git
 * ceremony. Every outcome carries a tagged code in `details`; refusal text always names the exact
 * recovery step. See docs/worktree-sync.md for the workflow and the G1-G11 gate table.
 */

function createWorktreeSyncSchema() {
	return Type.Object(
		{
			action: Type.Union(
				[
					Type.Literal("status"),
					Type.Literal("git_status"),
					Type.Literal("git_diff"),
					Type.Literal("git_add"),
					Type.Literal("git_commit"),
					Type.Literal("check"),
					Type.Literal("create_lane"),
					Type.Literal("sync"),
					Type.Literal("continue"),
					Type.Literal("abort_sync"),
					Type.Literal("land"),
					Type.Literal("release_lane"),
					Type.Literal("reconcile"),
				],
				{
					description:
						"status: full state (epoch, hub, lock, per-lane freshness, advice). git_status/git_diff: read the bound lane. git_add: stage validated paths inside the lane. git_commit: commit with a literal message. check: run the owner-configured check command. create_lane: new worktree+branch off main. sync: rebase main into a lane. continue: verify resolved conflicts (zero markers), stage, resume the rebase. abort_sync: abort the rebase. land: serialized, freshness-checked, gate-verified, ff-only. release_lane: remove a landed lane. reconcile: re-sync the registry with git.",
				},
			),
			laneKey: Type.Optional(
				Type.String({
					description: "Target lane; default: this session's bound lane (PI_WORKTREE_LANE).",
				}),
			),
			goalId: Type.Optional(Type.String({ description: "create_lane: goal that scopes the lane key." })),
			requirementId: Type.Optional(Type.String({ description: "create_lane: requirement this lane will work." })),
			paths: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"git_diff/git_add: literal lane-relative paths. git_commit: omit to commit staged changes, or list exact reviewed modified tracked files with a clean index to commit just those files without git_add.",
				}),
			),
			message: Type.Optional(Type.String()),
			confirm: Type.Optional(
				Type.String({
					description:
						'release_lane: pass exactly "yes-discard-lane" to discard a lane that still has unlanded commits or dirty files.',
				}),
			),
		},
		{ additionalProperties: false },
	);
}

const worktreeSyncSchema = createWorktreeSyncSchema();

export type WorktreeSyncToolInput = Static<typeof worktreeSyncSchema>;

export interface WorktreeSyncToolDeps {
	engineDeps: () => WorktreeSyncEngineDeps;
	settings: () => ResolvedWorktreeSyncSettings;
	boundLaneKey: () => string | undefined;
	/** True iff this is a worker session (see session-role.ts) -- narrows the action surface below. */
	isWorker: () => boolean;
}

/** Actions a worker session may run unconditionally -- read-only status plus the sync/conflict
 * cycle on its own bound lane. Everything else is refused as `role_forbidden`, EXCEPT `land`,
 * which is instead gated by the `worktreeSync.workerLand` setting (still subject to normal
 * ownership/freshness gating downstream when allowed). */
const WORKER_ALLOWED_ACTIONS: ReadonlySet<WorktreeSyncToolInput["action"]> = new Set([
	"status",
	"git_status",
	"git_diff",
	"git_add",
	"git_commit",
	"check",
	"sync",
	"continue",
	"abort_sync",
]);

function formatWorklist(worklist: ConflictWorklist): string[] {
	const lines = [
		`Conflicts at rebase step ${worklist.step}${worklist.stoppedAtCommit ? ` (replaying ${worklist.stoppedAtCommit.sha.slice(0, 12)}: ${worklist.stoppedAtCommit.subject})` : ""}:`,
	];
	for (const file of worklist.files) {
		lines.push(`- ${file.path} [${file.kind}]`);
	}
	lines.push(
		'Resolve the zdiff3 hunks in exactly these files (base section included), save, then call {"action":"continue"}. Staging and marker verification are automatic.',
	);
	return lines;
}

/** A path commit takes working-tree bytes. Never let it hide staged edits or expand to a directory. */
function scopedCommitRefusal(status: ExecResult, branch: string, paths: readonly string[]): string | undefined {
	if (status.code !== 0 || status.killed || status.errorMessage || status.stdoutTruncated || status.stderrTruncated)
		return "Could not verify the complete lane index. Check git_status and retry.";
	const { records, rest } = takeStatusRecords(Buffer.from(status.stdout));
	if (rest.length || !`\0${status.stdout}`.includes(`\0# branch.head ${branch}\0`))
		return "Could not verify the registered lane branch. Check worktree_sync status before committing.";
	const pending = new Set(paths.map((path) => path.split(sep).join("/")));
	for (const { text, path } of records) {
		// Porcelain v2 reports the index first. Intent-to-add (.A) also leaves an index entry.
		if (!text.startsWith("1 .") || text.startsWith("1 .A "))
			return "git_commit with paths requires a clean index. Review staged changes before committing without paths.";
		if (path && text.startsWith("1 .M N... 100")) pending.delete(path);
	}
	if (pending.size)
		return "List exact modified tracked files for git_commit. Review new files, then use git_add and git_commit without paths.";
	return undefined;
}

function formatStatus(status: SyncStatus): string[] {
	const lines = [
		`epoch ${status.epoch} | main ${status.mainBranch}@${status.mainSha.slice(0, 12)}` +
			`${status.hub ? ` | hub ${status.hub.clean ? "clean" : "has local changes"}` : " | hub: main not checked out"}` +
			`${status.lock.held ? ` | LOCK held by pid ${status.lock.holder?.pid ?? "?"}` : ""}`,
	];
	for (const lane of status.lanes) {
		const flags = [
			lane.registrationStatus !== "active" ? lane.registrationStatus : undefined,
			lane.rebaseInProgress ? "REBASE-IN-PROGRESS" : undefined,
			lane.syncBlockedBy ?? (lane.syncRequired ? "SYNC-REQUIRED" : lane.stale ? "stale" : "fresh"),
			lane.dirty ? "dirty" : undefined,
		]
			.filter(Boolean)
			.join(", ");
		lines.push(
			`- ${lane.laneKey} (${lane.branch}) +${lane.aheadOfMain}/-${lane.behindMain} [${flags}]` +
				`${lane.overlapWithLastLand.length > 0 ? ` overlap: ${lane.overlapWithLastLand.slice(0, 5).join(", ")}` : ""}`,
		);
	}
	if (status.lanes.length === 0) lines.push("(no lanes)");
	if (status.advice) lines.push(`advice: ${status.advice}`);
	return lines;
}

export function createWorktreeSyncToolDefinition(deps: WorktreeSyncToolDeps): ToolDefinition {
	return {
		name: "worktree_sync",
		label: "worktree_sync",
		description:
			"Parallel work in git worktree lanes: each agent has its own worktree/branch, integrated by rebase onto main and a serialized ff-only land that runs the gate command at the landing tip. Work only in your lane, never hub/main; main moves only through land. Commit the lane, then land; if stale, sync first, and on a sync conflict edit the listed files, then call continue. Landing while stale is refused and every refusal names the exact recovery step; git_add/git_commit may still save WIP while stale. status is the authoritative sync state; never infer it from raw git.",
		promptSnippet:
			"Review each lane with git_diff before git_commit. Sync stale lanes, then land one at a time. Check each result before continuing.",
		parameters: worktreeSyncSchema,
		executionMode: "sequential",
		async execute(_toolCallId, input: WorktreeSyncToolInput, signal) {
			const engineDeps: WorktreeSyncEngineDeps = { ...deps.engineDeps(), ...(signal ? { signal } : {}) };
			const settings = deps.settings();
			const laneKey = input.laneKey ?? deps.boundLaneKey();

			const respond = (lines: string[], details: unknown) => ({
				content: [{ type: "text" as const, text: lines.join("\n") }],
				details: details as Record<string, unknown>,
			});
			const needLane = (): string | undefined => {
				if (laneKey) return undefined;
				return "laneKey required: pass laneKey, or run inside a lane-bound session (PI_WORKTREE_LANE).";
			};

			const runTypedLaneAction = async (): Promise<ReturnType<typeof respond>> => {
				const missingLane = needLane();
				if (missingLane) return respond([missingLane], { code: "lane_not_found", message: missingLane });
				const context = await resolveRepoContext(engineDeps);
				if ("code" in context) return respond([`[${context.code}] ${context.message}`], context);
				const lane = await readLane(context.paths, laneKey!);
				if (lane?.status !== "active") {
					const message = `active lane '${laneKey}' is not available`;
					return respond([`[lane_not_found] ${message}`], { code: "lane_not_found", message });
				}
				const execInLane = (command: string, args: string[], timeout: number) =>
					engineDeps.exec(command, args, {
						cwd: lane.worktreePath,
						timeout,
						signal: engineDeps.signal,
						maxBuffer: 1024 * 1024,
					});

				if (
					input.paths !== undefined &&
					(!Array.isArray(input.paths) || (input.action === "git_commit" && !input.paths.length))
				) {
					const message = "Supply a non-empty list of relative files. Omit paths to commit staged changes.";
					return respond([`[path_outside_lane] ${message}`], { code: "path_outside_lane", message });
				}
				const requestedPaths = input.paths ?? [];
				const gitPaths: string[] = [];
				for (const requestedPath of requestedPaths) {
					if (
						typeof requestedPath !== "string" ||
						!requestedPath ||
						isAbsolute(requestedPath) ||
						requestedPath.includes("\0")
					) {
						const message = "git path must be a non-empty relative path without NUL";
						return respond([`[path_outside_lane] ${message}`], { code: "path_outside_lane", message });
					}
					const resolved = resolveLaneMutationPath(lane.worktreePath, requestedPath);
					if (!resolved) {
						const message = `path '${requestedPath}' escapes the lane worktree`;
						return respond([`[path_outside_lane] ${message}`], { code: "path_outside_lane", message });
					}
					gitPaths.push(relative(lane.worktreePath, resolved) || ".");
				}

				let command: string;
				let args: string[];
				switch (input.action) {
					case "git_status":
						command = "git";
						args = ["status", "--short", "--branch"];
						break;
					case "git_diff":
						command = "git";
						args = ["--literal-pathspecs", "diff", "--", ...gitPaths];
						break;
					case "git_add":
						if (gitPaths.length === 0 || gitPaths.includes(".")) {
							const message = "git_add requires explicit paths below the lane root";
							return respond([`[path_outside_lane] ${message}`], { code: "path_outside_lane", message });
						}
						command = "git";
						args = ["--literal-pathspecs", "add", "--", ...gitPaths];
						break;
					case "git_commit":
						if (typeof input.message !== "string" || !input.message.trim() || input.message.includes("\0")) {
							const message = "git_commit requires a non-empty literal message";
							return respond([`[git_failed] ${message}`], { code: "git_failed", message });
						}
						command = "git";
						args = ["commit", "-m", input.message];
						// A session committing the work of the worker bound to this lane records that worker as the
						// author; the committer stays the committing session. A worker's own commits already name it.
						if (lane.boundLaneId && !deps.isWorker())
							args.push("--author", workerAuthorIdentity(lane.boundLaneId));
						if (gitPaths.length) {
							engineDeps.signal?.throwIfAborted();
							const status = await execInLane(
								"git",
								[
									"--no-optional-locks",
									"-c",
									"core.fsmonitor=false",
									"status",
									"--porcelain=v2",
									"--branch",
									"-z",
									"--no-renames",
									"--untracked-files=no",
									"--ignore-submodules=none",
								],
								60_000,
							);
							engineDeps.signal?.throwIfAborted();
							const refusal = scopedCommitRefusal(status, lane.branch, gitPaths);
							if (refusal) return respond([`[git_failed] ${refusal}`], { code: "git_failed", message: refusal });
							args = ["--literal-pathspecs", ...args, "--only", "--", ...gitPaths];
						}
						break;
					case "check": {
						const trustedCommand = settings.gateCommand?.trim();
						if (!trustedCommand) {
							const message = "no trusted worktree check is configured";
							return respond([`[gate_command_unset] ${message}`], { code: "gate_command_unset", message });
						}
						command = process.platform === "win32" ? "cmd" : "sh";
						args = [process.platform === "win32" ? "/c" : "-c", trustedCommand];
						break;
					}
					default:
						return respond(["typed lane action is unavailable for this request"], { code: "role_forbidden" });
				}

				const check = input.action === "check";
				const result = await execInLane(command, args, check ? 900_000 : 60_000);
				const full = `${result.stdout}\n${result.stderr}`.trim();
				const output = full.slice(-8000);
				const truncated = result.stdoutTruncated || result.stderrTruncated || full.length > output.length;
				const receipt = { action: input.action, laneKey: lane.laneKey, truncated };
				const notice = truncated ? "[output truncated] " : "";
				if (result.code !== 0 || result.killed || result.errorMessage) {
					const code = check ? "gate_failed" : "git_failed";
					const failure = result.killed
						? "command interrupted"
						: (result.errorMessage ?? `${command} exited ${result.code}`);
					return respond([`[${code}] ${notice}${output || failure}`], {
						...receipt,
						code,
						exitCode: result.code,
					});
				}
				const success = check ? "trusted check passed" : `${input.action} completed`;
				return respond([notice + (output || success)], { ...receipt, code: "ok" });
			};

			if (deps.isWorker()) {
				const bound = deps.boundLaneKey();
				if (input.laneKey !== undefined && input.laneKey !== bound) {
					const message = "workers may only target their bound lane";
					return respond([message], { code: "role_forbidden", message });
				}
				const landAllowed = input.action === "land" && settings.workerLand === "allow";
				if (!WORKER_ALLOWED_ACTIONS.has(input.action) && !landAllowed) {
					const message =
						input.action === "land"
							? 'workers may not land (worktreeSync.workerLand is "deny")'
							: `workers may not run action "${input.action}"`;
					return respond([message], { code: "role_forbidden", message });
				}
			}

			switch (input.action) {
				case "git_status":
				case "git_diff":
				case "git_add":
				case "git_commit":
				case "check":
					return runTypedLaneAction();
				case "status": {
					const status = await buildSyncStatus(engineDeps, { policy: settings.syncPolicy });
					if (status.code !== "ok") return respond([`[${status.code}] ${status.message}`], status);
					return respond(formatStatus(status), status);
				}
				case "create_lane": {
					const created = await createLane(engineDeps, {
						...(input.laneKey !== undefined ? { laneKey: input.laneKey } : {}),
						...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
						...(input.requirementId !== undefined ? { requirementId: input.requirementId } : {}),
					});
					if (created.code !== "ok") return respond([`[${created.code}] ${created.message}`], created);
					return respond(
						[
							`lane '${created.lane.laneKey}' created: branch ${created.lane.branch}, checkout ${created.lane.worktreePath}`,
						],
						created,
					);
				}
				case "sync": {
					const missing = needLane();
					if (missing) return respond([missing], { code: "lane_not_found", message: missing });
					const synced = await syncLane(engineDeps, { laneKey: laneKey as string });
					if (synced.code === "sync_clean") {
						return respond(
							[
								synced.alreadyFresh
									? `lane '${synced.laneKey}' already contains current main -- nothing to do`
									: `lane '${synced.laneKey}' rebased onto current main (auto-continued ${synced.autoContinued} step(s))`,
							],
							synced,
						);
					}
					if (synced.code === "sync_conflicts") return respond(formatWorklist(synced.worklist), synced);
					return respond(
						[`[${synced.code}] ${synced.message}${synced.paths ? `\n${synced.paths.join("\n")}` : ""}`],
						synced,
					);
				}
				case "continue": {
					const missing = needLane();
					if (missing) return respond([missing], { code: "lane_not_found", message: missing });
					const continued = await continueSync(engineDeps, { laneKey: laneKey as string });
					if (continued.code === "sync_clean") {
						return respond(
							[`lane '${continued.laneKey}' rebase completed -- lane is fresh relative to the synced main`],
							continued,
						);
					}
					if (continued.code === "sync_conflicts") return respond(formatWorklist(continued.worklist), continued);
					return respond(
						[
							`[${continued.code}] ${continued.message}${continued.paths ? `\n${continued.paths.join("\n")}` : ""}`,
						],
						continued,
					);
				}
				case "abort_sync": {
					const missing = needLane();
					if (missing) return respond([missing], { code: "lane_not_found", message: missing });
					const aborted = await abortSync(engineDeps, { laneKey: laneKey as string });
					if (aborted.code !== "ok") return respond([`[${aborted.code}] ${aborted.message}`], aborted);
					return respond(
						[`lane '${aborted.laneKey}' rebase aborted -- back to its pre-sync tip (still stale)`],
						aborted,
					);
				}
				case "land": {
					const missing = needLane();
					if (missing) return respond([missing], { code: "lane_not_found", message: missing });
					const landed = await landLane(engineDeps, {
						laneKey: laneKey as string,
						gate: settings.gate,
						...(settings.gateCommand !== undefined ? { gateCommand: settings.gateCommand } : {}),
						gateTimeoutMs: settings.gateTimeoutMs,
					});
					if (landed.code !== "ok") {
						return respond(
							[
								`[${landed.code}] ${landed.message}`,
								...(landed.paths ?? []),
								...(landed.code === "gate_failed" && landed.gitStderr ? [landed.gitStderr] : []),
							],
							landed,
						);
					}
					return respond(
						[
							`lane '${landed.laneKey}' LANDED: epoch ${landed.epoch}, main is now ${landed.mainSha.slice(0, 12)} (gate: ${landed.gate}). All other lanes must sync before their next land.`,
						],
						landed,
					);
				}
				case "release_lane": {
					const missing = needLane();
					if (missing) return respond([missing], { code: "lane_not_found", message: missing });
					const released = await releaseLane(engineDeps, {
						laneKey: laneKey as string,
						...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
					});
					if (released.code !== "released") return respond([`[${released.code}] ${released.message}`], released);
					return respond([`lane '${released.laneKey}' released`], released);
				}
				case "reconcile": {
					const reconciled = await reconcile(engineDeps);
					if (reconciled.code !== "reconciled")
						return respond([`[${reconciled.code}] ${reconciled.message}`], reconciled);
					return respond(
						[
							`reconciled: ${reconciled.orphanedLaneKeys.length} orphaned, ${reconciled.reRegisteredLaneKeys.length} re-registered, ${reconciled.ownerClearedLaneKeys.length} owners cleared${reconciled.staleLockReleased ? ", stale lock released" : ""}`,
						],
						reconciled,
					);
				}
			}
		},
	};
}
