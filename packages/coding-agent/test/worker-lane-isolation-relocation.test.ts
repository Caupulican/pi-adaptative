import "./setup-tool-catalog.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { hostFindingBlockerLine } from "../src/core/autonomy/host-findings.ts";
import type { SessionConfinement } from "../src/core/autonomy/session-confinement.ts";
import { handoffClaimValue } from "../src/core/delegation/worker-claim.ts";
import type { WorkerDelegationRequest } from "../src/core/delegation/worker-delegation-request.ts";
import { authorityDigest, placementOf } from "../src/core/delegation/worker-escalation.ts";
import { buildWorkerExecutionPlan } from "../src/core/delegation/worker-execution-policy.ts";
import {
	formatRetiredLaneOutcome,
	relocatedInto,
	WorkerLaneIsolation,
} from "../src/core/delegation/worker-lane-isolation.ts";
import { type Outcome, publishOutcome } from "../src/core/delegation/worker-outcome.ts";
import { WorkerOutcomeFollowUp } from "../src/core/delegation/worker-outcome-follow-up.ts";
import {
	type WorkerLanePlacement,
	type WorkerScopeHost,
	workerCeilingOf,
	workerHostScope,
} from "../src/core/delegation/worker-parent-ceiling.ts";
import { workerRequestForDispatch } from "../src/core/delegation/worker-start-phases.ts";
import { createLaneToolSurface, type LaneToolSurface } from "../src/core/execution/lane-tool-surface.ts";
import type { FleetDispatch } from "../src/core/fleet/fleet-types.ts";
import { createGoalState } from "../src/core/goals/goal-state.ts";
import type { HostRequirementChecks } from "../src/core/goals/session-requirement-check.ts";
import {
	type ExecutionGrant,
	ORCHESTRATION_SCHEMA_VERSION,
	type OrchestrationProfile,
	type ToolCapabilityManifest,
	type WorkerExecutionAuthorityContract,
	type WorkerExecutionContract,
} from "../src/core/orchestration/contracts.ts";
import { goalObjectiveId } from "../src/core/orchestration/goal-objective-id.ts";
import type { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime-state.ts";
import { resolveWorkerDelegationSettings } from "../src/core/settings/worker-delegation-settings.ts";
import { resolveWorkerOutcomeSettings } from "../src/core/settings/worker-outcome-settings.ts";
import { releaseLane, type WorktreeSyncEngineDeps } from "../src/core/worktree-sync/git-engine.ts";
import { readLane, syncStorePaths, writeLane } from "../src/core/worktree-sync/store.ts";
import { createWorkerLane, findLaneByDirectory } from "../src/core/worktree-sync/worker-lane.ts";
import { AgentToolPolicyDeniedError, captureExecutionContext, type ExecutionContext } from "../src/kernel/index.ts";

const isolation = new WorkerLaneIsolation({
	engineDeps: () => undefined,
	isolateByDefault: () => false,
	notifyParent: () => {},
	warn: () => {},
});

const root = path.resolve(tmpdir(), "pi-lane-relocation-root");
const lane = join(root, ".pi", "worker-lanes", "lane-a");
const outside = path.resolve(tmpdir(), "pi-lane-relocation-outside");
const context = { cwd: lane } as ExecutionContext;

function relocated(path: string): string | undefined {
	const request: Pick<WorkerDelegationRequest, "authority" | "savedIntent"> = { authority: { path } };
	return isolation.relocateRequest(request, root, context).authority?.path;
}

describe("worker lane request relocation", () => {
	it.each([
		["src", join(lane, "src")],
		[join(root, "src"), join(lane, "src")],
		[join(root, "src", "nested"), join(lane, "src", "nested")],
		[outside, outside],
	])("moves authority path %s to %s when it is inside the source workspace", (path, expected) => {
		expect(relocated(path)).toBe(expected);
	});

	it("keeps an outside workspace path outside the lane for the admission containment check", () => {
		const relocatedOutside = relocated(outside);
		expect(relocatedOutside).toBe(outside);
		expect(isolation.isInsideLane(lane, relocatedOutside!)).toBe(false);
	});

	it("relocates the workspace path and each extra write path with the same root mapping", () => {
		const request: Pick<WorkerDelegationRequest, "authority" | "savedIntent"> = {
			authority: { path: "src", writePaths: ["src/a.ts", "other/b.ts", outside] },
		};
		expect(isolation.relocateRequest(request, root, context).authority).toEqual({
			path: join(lane, "src"),
			writePaths: [join(lane, "src", "a.ts"), join(lane, "other", "b.ts"), outside],
		});
	});

	it("uses the lane root when re-admitting from a nested workspace context", () => {
		const request: Pick<WorkerDelegationRequest, "authority" | "savedIntent"> = {
			authority: { path: join(root, "src"), writePaths: ["src/generated"] },
		};
		const nestedContext = { cwd: join(lane, "src") } as ExecutionContext;

		expect(isolation.relocateRequest(request, root, nestedContext, lane).authority).toEqual({
			path: join(lane, "src"),
			writePaths: [join(lane, "src", "generated")],
		});
	});

	it("relocates authority readPaths alongside path and writePaths", () => {
		const request: Pick<WorkerDelegationRequest, "authority" | "savedIntent"> = {
			authority: {
				path: "src",
				readPaths: ["src", join(root, "docs"), outside],
				writePaths: ["src/a.ts"],
			},
		};
		expect(isolation.relocateRequest(request, root, context).authority).toEqual({
			path: join(lane, "src"),
			readPaths: [join(lane, "src"), join(lane, "docs"), outside],
			writePaths: [join(lane, "src", "a.ts")],
		});
	});

	it("relocates profile readPaths alongside authority readPaths in saved execution contracts", () => {
		const worktreesBaseDir = path.resolve(tmpdir(), "pi-lane-contract-worktrees");
		const checkoutRoot = path.resolve(tmpdir(), "pi-lane-contract-checkout");
		const laneRoot = join(worktreesBaseDir, "repo", "adhoc-1");
		const laneSrc = join(laneRoot, "src");
		const laneDocs = join(laneRoot, "docs");
		const checkoutSrc = join(checkoutRoot, "src");
		const checkoutDocs = join(checkoutRoot, "docs");
		const laneIsolation = new WorkerLaneIsolation({
			engineDeps: (cwd) => ({
				cwd,
				worktreesBaseDir,
				options: { maxLanes: 4 },
				exec: async () => ({
					stdout: "",
					stderr: "",
					code: 0,
					killed: false,
					stdoutTruncated: false,
					stderrTruncated: false,
				}),
			}),
			isolateByDefault: () => false,
			notifyParent: () => {},
			warn: () => {},
		});
		const contractContext = captureExecutionContext({
			attachment: {
				workspaceId: "ws-1",
				attachmentId: "att-1",
				root: laneRoot,
				flavor: process.platform === "win32" ? "win32" : "posix",
				caseSensitive: process.platform !== "win32",
			},
			sessionId: "sess-1",
			generation: 1,
			cwd: laneSrc,
		});
		const modelBinding = { provider: "openai", modelId: "gpt-4o", thinkingLevel: "off" } as const;
		const contract: WorkerExecutionContract = {
			schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
			worker: {
				schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
				profile: {
					schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
					profileId: "lane-contract-worker",
					description: "Lane contract worker",
					role: "implementer",
					modelPolicy: { mode: "fixed", candidates: [modelBinding] },
					capabilityCeiling: ["filesystem.read", "filesystem.write"],
					toolNames: ["read", "write", "edit"],
					workspacePath: checkoutSrc,
					readPaths: [checkoutSrc, checkoutDocs, outside],
					writePaths: [checkoutSrc],
					resourceProfileNames: [],
					dispatchProfileIds: [],
					budget: {},
					maxConcurrent: 1,
					leaseTtlMs: 60_000,
					requireIndependentVerification: false,
					createdAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
				},
				modelBinding,
				authority: {
					cwd: checkoutSrc,
					capabilities: ["filesystem.read", "filesystem.write"],
					toolNames: ["read", "write", "edit"],
					readPaths: [checkoutSrc, checkoutDocs, outside],
					writePaths: [checkoutSrc],
					deniedPaths: [],
					budget: {},
				},
				resourcePointers: [],
			},
		};
		const relocated = laneIsolation.relocateContract(contract, contractContext, checkoutRoot, laneRoot);
		expect(relocated.worker.profile.workspacePath).toBe(laneSrc);
		expect(relocated.worker.profile.readPaths).toEqual([laneSrc, laneDocs, outside]);
		expect(relocated.worker.profile.writePaths).toEqual([laneSrc]);
		expect(relocated.worker.authority.cwd).toBe(laneSrc);
		expect(relocated.worker.authority.readPaths).toEqual([laneSrc, laneDocs, outside]);
		expect(relocated.worker.authority.writePaths).toEqual([laneSrc]);
		expect(relocated.worker.executionContext?.cwd).toBe(laneSrc);
	});
});

describe("worker worktree lane readPaths isolation", () => {
	const baseCheckout = path.resolve(tmpdir(), "pi-lane-read-anchor-base");
	const agentDir = path.resolve(tmpdir(), "pi-lane-read-anchor-agent");
	const laneRoot = path.resolve(tmpdir(), "pi-lane-read-anchor-worktrees", "repo", "adhoc-1");
	const siblingRepo = path.resolve(tmpdir(), "BinaryAnalysis-read-anchor");
	const settings = resolveWorkerDelegationSettings({});

	function makeHost(): WorkerScopeHost {
		return {
			getCwd: () => baseCheckout,
			getAgentDir: () => agentDir,
			workerCeiling: () => "unbounded",
			servesLaneMemory: () => false,
			getSettingsManager: () => ({ getMemoryRetrievalSettings: () => ({ enabled: false }) }),
		};
	}

	function makeProfile(workspacePath: string): OrchestrationProfile {
		return {
			schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
			profileId: "worktree-worker",
			description: "Worktree isolation worker",
			role: "implementer",
			modelPolicy: { mode: "fixed", candidates: [{ provider: "openai", modelId: "gpt-4o", thinkingLevel: "off" }] },
			capabilityCeiling: ["filesystem.read", "filesystem.write", "process.exec"],
			toolNames: ["read", "write", "edit", "bash"],
			workspacePath,
			resourceProfileNames: [],
			dispatchProfileIds: [],
			budget: {},
			maxConcurrent: 1,
			leaseTtlMs: 60_000,
			requireIndependentVerification: false,
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		};
	}

	const lanes: WorkerLanePlacement = {
		laneOf(directory, sessionCwd) {
			if (directory === laneRoot || directory.startsWith(`${laneRoot}${sep}`)) {
				return (entry) => relocatedInto(sessionCwd, laneRoot, entry);
			}
			if (directory.includes("unplaced-lane")) {
				return { unplaced: "lane checkout could not be resolved" };
			}
			return undefined;
		},
	};

	it("anchors reads to laneRoot without leaking baseCheckout when placed at laneRoot or nested laneRoot/src", () => {
		const host = makeHost();
		for (const workspace of [laneRoot, join(laneRoot, "src")]) {
			const expected = workspace === laneRoot ? [laneRoot] : [join(laneRoot, "src"), laneRoot];
			for (const executionCwd of [workspace, undefined]) {
				const profile = makeProfile(workspace);
				const scope = workerHostScope(host, executionCwd ?? profile.workspacePath, lanes);
				expect(scope.parentCeiling).toBe("unbounded");
				expect(scope.parentReadAnchor).toBe(laneRoot);
				const plan = buildWorkerExecutionPlan({
					profile,
					settings,
					cwd: baseCheckout,
					executionCwd,
					...scope,
				});
				expect(plan.readPaths).toEqual(expected);
				expect(plan.readPaths).not.toContain(baseCheckout);
			}
		}
	});

	it("fails closed to [cwd] when a lane is unplaced", () => {
		const unplacedDir = path.resolve(tmpdir(), "pi-lane-read-anchor-worktrees", "repo", "unplaced-lane", "src");
		const scope = workerHostScope(makeHost(), unplacedDir, lanes);
		expect(scope.parentReadAnchor).toBeNull();
		const plan = buildWorkerExecutionPlan({
			profile: makeProfile(unplacedDir),
			settings,
			cwd: baseCheckout,
			executionCwd: unplacedDir,
			...scope,
		});
		expect(plan.readPaths).toEqual([unplacedDir]);
		expect(plan.readPaths).not.toContain(baseCheckout);
	});

	it("keeps parentCwd readable for a cross-repo worker outside managed lanes", () => {
		const scope = workerHostScope(makeHost(), siblingRepo, lanes);
		expect(scope.parentReadAnchor).toBeUndefined();
		const plan = buildWorkerExecutionPlan({
			profile: makeProfile(siblingRepo),
			settings,
			cwd: baseCheckout,
			executionCwd: siblingRepo,
			...scope,
		});
		expect(plan.readPaths).toEqual([siblingRepo, baseCheckout]);
	});
});

describe("worker lane eligibility", () => {
	it.each(["interrupted", "suppressed-untracked"])(
		"keeps the shared checkout after %s status evidence",
		async (scenario) => {
			const temp = mkdtempSync(join(tmpdir(), "pi-worker-lane-eligibility-"));
			try {
				const checkout = join(temp, "checkout");
				mkdirSync(checkout);
				const statuses: string[][] = [];
				const deps: WorktreeSyncEngineDeps = {
					cwd: checkout,
					worktreesBaseDir: join(temp, "lanes"),
					options: { maxLanes: 1 },
					exec: async (_command, args) => {
						let stdout: string;
						if (args[0] === "rev-parse" && args.includes("--show-toplevel"))
							stdout = `${checkout}\n${join(checkout, ".git")}\n`;
						else if (args[0] === "rev-parse" && args.at(-1) === "refs/heads/main") stdout = `${"a".repeat(40)}\n`;
						else if (args[0] === "worktree" && args[1] === "list")
							stdout = `worktree ${checkout}\nbranch refs/heads/main\n`;
						else if (args[0] === "status") {
							statuses.push([...args]);
							// A local showUntrackedFiles=no setting hides the file unless the caller overrides it.
							stdout =
								scenario === "suppressed-untracked" && args.includes("--untracked-files=all")
									? "? hidden.txt\0"
									: "";
						} else throw new Error("Unsafe status evidence must not reach lane creation");
						return {
							stdout,
							stderr: "",
							code: 0,
							killed: args[0] === "status" && scenario === "interrupted",
							stdoutTruncated: false,
							stderrTruncated: false,
						};
					},
				};
				await expect(createWorkerLane(deps, "eligibility")).resolves.toMatchObject({
					kind: "shared",
					reason: scenario === "interrupted" ? "git_error" : "checkout_dirty",
				});
				expect(statuses).toEqual([
					["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=none"],
				]);
			} finally {
				rmSync(temp, { recursive: true, force: true });
			}
		},
	);
});

describe("worker lane lookup from a nested workspace", () => {
	it("resolves through the containing registered worktree and does not cross a nested repository", async () => {
		const temp = mkdtempSync(join(tmpdir(), "pi-worker-lane-lookup-"));
		try {
			const hub = join(temp, "hub");
			const laneRoot = join(temp, "lanes", "repo", "lane-a");
			const nested = join(laneRoot, "src");
			const common = join(hub, ".git");
			mkdirSync(nested, { recursive: true });
			mkdirSync(common, { recursive: true });
			const lane = {
				laneKey: "lane-a",
				branch: "pi/wt/lane-a",
				worktreePath: laneRoot,
				status: "active" as const,
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			};
			await writeLane(syncStorePaths(common), lane);

			const depsForTopLevel = (topLevel: string, dirty = false): WorktreeSyncEngineDeps => ({
				cwd: nested,
				worktreesBaseDir: join(temp, "lanes"),
				options: { maxLanes: 4 },
				exec: async (_command, args) => {
					const stdout = args.includes("--git-path")
						? `${join(common, "rebase-merge")}\n${join(common, "rebase-apply")}\n`
						: args[0] === "rev-parse" && args.includes("--show-toplevel")
							? `${topLevel}\n${common}\n`
							: args[0] === "rev-parse" && args[1] === "--verify"
								? `${"a".repeat(40)}\n`
								: args[0] === "worktree" && args[1] === "list"
									? `worktree ${hub}\nbranch refs/heads/main\n`
									: args[0] === "rev-list"
										? "0 1\n"
										: args[0] === "status" && dirty
											? "1 .M N... 100644 100644 100644 abc abc file.txt\0"
											: "";
					return {
						stdout,
						stderr: "",
						code: 0,
						killed: false,
						stdoutTruncated: false,
						stderrTruncated: false,
					};
				},
			});

			expect(await findLaneByDirectory(depsForTopLevel(laneRoot), nested)).toEqual(lane);
			expect(await findLaneByDirectory(depsForTopLevel(nested), nested)).toBeUndefined();
			const isolationFor = (topLevel: string) =>
				new WorkerLaneIsolation({
					engineDeps: () => depsForTopLevel(topLevel),
					isolateByDefault: () => false,
					notifyParent: () => {},
					warn: () => {},
				});
			expect(await isolationFor(laneRoot).laneRootAt(nested)).toBe(laneRoot);
			expect(await isolationFor(nested).laneRootAt(nested)).toBeUndefined();

			const notices: string[] = [];
			const isolation = new WorkerLaneIsolation({
				engineDeps: () => depsForTopLevel(laneRoot, true),
				isolateByDefault: () => false,
				notifyParent: (text) => notices.push(text),
				warn: () => {},
			});
			await isolation.bind(nested, "worker-a");
			expect((await readLane(syncStorePaths(common), lane.laneKey))?.boundLaneId).toBe("worker-a");
			const finding = await isolation.claimFinding(nested, "worker-a");
			expect(finding?.text).toContain(lane.worktreePath);
			const handoff = handoffClaimValue(hostFindingBlockerLine(finding!), false);
			expect(handoff).toContain(`worktree_sync git_diff laneKey=${lane.laneKey}`);
			expect(handoff).toContain("Clean index + reviewed tracked edits: git_commit(paths)");
			expect(handoff).toContain("Sync if stale, then land.");
			expect(await isolation.release(nested, "worker-a", "attempt-a")).toMatchObject({ kind: "abandoned" });
			expect((await readLane(syncStorePaths(common), lane.laneKey))?.status).toBe("active");
			expect(notices).toHaveLength(1);

			// Only one successor may acquire the source's dirty checkout. Its predecessor's delayed
			// release and an unused-lane cleanup that previously saw no owner must both leave it intact.
			const marker = join(nested, "pending.txt");
			writeFileSync(marker, "pending edit");
			const successors = ["worker-b", "worker-c"];
			const transfers = await Promise.allSettled(successors.map((id) => isolation.transfer(nested, "worker-a", id)));
			expect(transfers.filter((result) => result.status === "fulfilled")).toHaveLength(1);
			const successor = successors[transfers.findIndex((result) => result.status === "fulfilled")]!;
			await isolation.transfer(nested, "worker-a", successor);
			expect(await isolation.release(nested, "worker-a", "attempt-a")).toMatchObject({ kind: "superseded" });
			expect(
				await releaseLane(depsForTopLevel(laneRoot), { laneKey: lane.laneKey, expectBoundLaneId: null }),
			).toMatchObject({ code: "lane_bound_elsewhere" });
			expect(await readLane(syncStorePaths(common), lane.laneKey)).toMatchObject({
				status: "active",
				boundLaneId: successor,
			});
			expect(await isolation.claimFinding(nested, "worker-a")).toBeUndefined();
			expect((await isolation.claimFinding(nested, successor))?.text).toContain(laneRoot);
			expect(readFileSync(marker, "utf8")).toBe("pending edit");
			await isolation.transfer(nested, successor, "worker-a");
			expect((await readLane(syncStorePaths(common), lane.laneKey))?.boundLaneId).toBe("worker-a");
			expect(notices).toHaveLength(1);

			const gitDir = join(common, "worktrees", "lane-a");
			mkdirSync(gitDir, { recursive: true });
			writeFileSync(join(gitDir, "commondir"), "../..");
			writeFileSync(join(laneRoot, ".git"), `gitdir: ${gitDir}\n`);
			// Goal authority rechecks the registration even after an ordinary lane lookup cached it.
			expect(typeof isolation.laneOf(nested, hub)).toBe("function");
			const goalMove = isolation.goalLaneOf(nested, hub);
			expect(typeof goalMove).toBe("function");
			if (typeof goalMove === "function")
				expect(goalMove(join(hub, "src", "a.ts"))).toBe(join(laneRoot, "src", "a.ts"));
			const registration = (await readLane(syncStorePaths(common), lane.laneKey))!;
			await writeLane(syncStorePaths(common), { ...registration, status: "released" });
			expect(isolation.goalLaneOf(nested, hub)).toMatchObject({ unplaced: expect.any(String) });
			await writeLane(syncStorePaths(common), registration);
			const relocatedRoot = new WorkerLaneIsolation({
				engineDeps: () => ({ ...depsForTopLevel(laneRoot), worktreesBaseDir: join(temp, "new-lanes") }),
				isolateByDefault: () => false,
				notifyParent: () => {},
				warn: () => {},
			});
			await expect(relocatedRoot.transfer(nested, "worker-a", "worker-d")).rejects.toThrow(
				"configured worktree root",
			);
			expect((await readLane(syncStorePaths(common), lane.laneKey))?.boundLaneId).toBe("worker-a");
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	});
});

describe("the scope lent by an SDK owner session", () => {
	const tools = ["read", "write", "edit"];
	const base = { deniedPaths: [], credentialExposure: "deny" as const, shellEnvironment: () => ({}) };
	const source = (confinement: SessionConfinement) => ({
		getSessionConfinement: () => confinement,
		getForegroundToolNames: () => tools,
		getCapabilityEnvelope: () => undefined,
	});

	it("preserves host reach for an unconfined owner", () => {
		expect(workerCeilingOf({ lendsOwnerReach: true }, source(base))).toBe("unbounded");
	});

	it("holds child grants to explicit read and write roots and process capabilities", () => {
		const scope = {
			...base,
			readScope: { cwd: root, readRoots: [root], deniedPaths: [outside] },
			writeRoots: [root],
			deniedPaths: [outside],
		};
		const ceiling = workerCeilingOf({ lendsOwnerReach: true }, source(scope));
		expect(ceiling).toMatchObject({ readRoots: [root], writeRoots: [root], deniedPaths: [outside] });
		expect(ceiling !== "unbounded" && ceiling.capabilities.includes("process.exec")).toBe(false);
	});
});

describe("worker read counterpart guidance", () => {
	async function withLane(
		confined: boolean,
		check: (fixture: { source: string; lane: string; cwd: string; surface: LaneToolSurface }) => Promise<void>,
	): Promise<void> {
		const temp = mkdtempSync(join(tmpdir(), "pi-worker-read-counterpart-"));
		const source = join(temp, "parent");
		const lane = join(temp, "lane");
		const cwd = join(lane, "src", "nested");
		for (const directory of [join(source, "src"), cwd]) mkdirSync(directory, { recursive: true });
		writeFileSync(join(source, "src", "owned.ts"), "parent-checkout-content\n");
		writeFileSync(join(lane, "src", "owned.ts"), "worker-copy-content\n");
		const deniedPaths = [join(source, "source-private.txt"), join(lane, "lane-private.txt")];
		const tools = ["read", "write", "edit"];
		const grant: ExecutionGrant = {
			schemaVersion: 1,
			grantId: "worker-read-counterpart",
			objectiveId: "objective",
			taskId: "task",
			attemptId: "attempt",
			subjectId: "worker",
			role: "implementer",
			capabilities: ["filesystem.read", "filesystem.write"],
			allowedTools: tools,
			resources: [],
			readPaths: [lane],
			writePaths: [lane],
			deniedPaths,
			budget: { maxToolCalls: 20 },
			policyVersion: "fixture",
			decisionTrace: [],
			issuedAt: "2026-01-01T00:00:00.000Z",
		};
		const manifests: ToolCapabilityManifest[] = tools.map((toolName) => ({
			toolName,
			moduleSpecifier: `builtin:${toolName}`,
			capabilities: [toolName === "read" ? "filesystem.read" : "filesystem.write"],
			roles: ["implementer"],
			enforcements: ["path-scope"],
		}));
		const surface = createLaneToolSurface({
			cwd,
			grant,
			toolManifests: manifests,
			writeEnabled: true,
			writePaths: [lane],
			deniedPaths,
			...(confined ? { readScopeRoots: [lane] } : {}),
			laneReadCounterpart: (target) => relocatedInto(source, lane, target),
		});
		try {
			await check({ source, lane, cwd, surface });
		} finally {
			await surface.dispose();
			rmSync(temp, { recursive: true, force: true });
		}
	}

	it.each([true, false])("retries the worker copy from nested cwd, with read confinement %s", async (confined) => {
		await withLane(confined, async ({ source, lane, cwd, surface }) => {
			const read = surface.tools.find((tool) => tool.name === "read")!;
			const original = join(source, "src", "owned.ts");
			const retry = path.relative(cwd, join(lane, "src", "owned.ts"));
			const refusal = await surface.admitHostCall("read", { path: original });
			expect(refusal).toMatchObject({ block: true });
			expect(refusal?.correction).toContain(`retry read with path ${JSON.stringify(retry)}`);
			await expect(read.execute("original", { path: original })).rejects.toMatchObject({
				name: "AgentToolPolicyDeniedError",
				correction: refusal?.correction,
			});
			expect(await surface.admitHostCall("read", { path: retry })).toBeUndefined();
			const result = await read.execute("retry", { path: retry });
			const text = result.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			expect(text).toContain("worker-copy-content");
			expect(text).not.toContain("parent-checkout-content");
			expect(readFileSync(original, "utf8")).toBe("parent-checkout-content\n");
		});
	});

	it.each(["source-private", "lane-private", "missing", "symlink-escape", "unrelated", "write", "edit"] as const)(
		"keeps %s refused without a counterpart hint",
		async (kind) => {
			await withLane(true, async ({ source, lane, surface }) => {
				let target = join(source, "src", "owned.ts");
				let toolName = "read";
				if (kind === "source-private") {
					target = join(source, "source-private.txt");
					writeFileSync(target, "source-private-content");
					writeFileSync(join(lane, "source-private.txt"), "mapped-public-copy");
				} else if (kind === "lane-private") {
					target = join(source, "lane-private.txt");
					writeFileSync(target, "source-public-copy");
					writeFileSync(join(lane, "lane-private.txt"), "worker-private-content");
				} else if (kind === "missing") {
					target = join(source, "missing.txt");
					writeFileSync(target, "only-present-in-parent");
				} else if (kind === "symlink-escape") {
					target = join(source, "linked.txt");
					writeFileSync(target, "parent-link-name");
					symlinkSync(join(source, "src", "owned.ts"), join(lane, "linked.txt"), "file");
				} else if (kind === "unrelated") {
					target = join(path.dirname(source), "unrelated.txt");
					writeFileSync(target, "unrelated-content");
				} else if (kind === "write" || kind === "edit") {
					toolName = kind;
				}
				const args = { path: target, content: "refused replacement", oldText: "parent", newText: "changed" };
				const refusal = await surface.admitHostCall(toolName, args);
				expect(refusal).toMatchObject({ block: true });
				expect(refusal?.correction).toBeUndefined();
				expect(refusal?.reason).not.toContain("retry read");
				const tool = surface.tools.find((candidate) => candidate.name === toolName)!;
				const error = await tool.execute(`refused-${kind}`, args).catch((error: unknown) => error);
				expect(error).toBeInstanceOf(AgentToolPolicyDeniedError);
				expect((error as AgentToolPolicyDeniedError).correction).toBeUndefined();
				expect(readFileSync(join(source, "src", "owned.ts"), "utf8")).toBe("parent-checkout-content\n");
				expect(readFileSync(join(lane, "src", "owned.ts"), "utf8")).toBe("worker-copy-content\n");
			});
		},
	);
});

describe("worktree lane escalation authority digest and read scope", () => {
	const checkoutRoot = path.resolve(tmpdir(), "pi-lane-escalation-checkout");
	const worktreesBaseDir = path.resolve(tmpdir(), "pi-lane-escalation-worktrees");
	const lane1Root = join(worktreesBaseDir, "repo", "adhoc-1");
	const lane2Root = join(worktreesBaseDir, "repo", "adhoc-2");
	const lane1Src = join(lane1Root, "src");
	const lane2Src = join(lane2Root, "src");

	function makeAuthority(cwd: string, readPaths: string[], writePaths: string[]): WorkerExecutionAuthorityContract {
		return {
			cwd,
			capabilities: ["filesystem.read", "filesystem.write"],
			toolNames: ["read", "write", "edit"],
			readPaths,
			writePaths,
			deniedPaths: [],
			budget: {},
		};
	}

	it("matches authorityDigest across distinct fresh worktree lanes for a focused workspace with lane-root read scope", () => {
		const placement1 = placementOf(lane1Src, checkoutRoot, { isLane: true, root: lane1Root }, true)!;
		const placement2 = placementOf(lane2Src, checkoutRoot, { isLane: true, root: lane2Root }, true)!;
		const digest1 = authorityDigest(makeAuthority(lane1Src, [lane1Src, lane1Root], [lane1Src]), placement1);
		const digest2 = authorityDigest(makeAuthority(lane2Src, [lane2Src, lane2Root], [lane2Src]), placement2);
		expect(authorityDigest(makeAuthority(lane1Src, [join(lane1Root, "..notes", "a")], []), placement1)).toBe(
			authorityDigest(makeAuthority(lane2Src, [join(lane2Root, "..notes", "a")], []), placement2),
		);
		expect(digest1).toBe(digest2);
	});

	it("changes authorityDigest when laneWorkspace changes or when a path outside laneRoot is included", () => {
		const placement1 = placementOf(lane1Src, checkoutRoot, { isLane: true, root: lane1Root }, true)!;
		const digest1 = authorityDigest(makeAuthority(lane1Src, [lane1Src, lane1Root], [lane1Src]), placement1);

		const lane2Other = join(lane2Root, "other");
		const redirectedPlacement = placementOf(lane2Other, checkoutRoot, { isLane: true, root: lane2Root }, true)!;
		const redirectedDigest = authorityDigest(
			makeAuthority(lane2Other, [lane2Other, lane2Root], [lane2Other]),
			redirectedPlacement,
		);
		expect(redirectedDigest).not.toBe(digest1);

		const placement2 = placementOf(lane2Src, checkoutRoot, { isLane: true, root: lane2Root }, true)!;
		const outsideLeakDigest = authorityDigest(
			makeAuthority(lane2Src, [lane2Src, lane2Root, checkoutRoot], [lane2Src]),
			placement2,
		);
		expect(outsideLeakDigest).not.toBe(digest1);
	});

	const rerunStates = [
		"current",
		"abort",
		"cancelled",
		"superseded",
		"new-attempt",
		"truncated",
		"successor",
		"goal-replaced",
		"other-goal",
	];
	it.each(rerunStates)("owns a focused rerun through placement with pinned authority (%s)", async (state) => {
		const now = "2026-01-01T00:00:00.000Z";
		let goal = createGoalState({ goalId: "source", userGoal: "Update src files", now });
		goal.requirements = [
			{
				id: "req-2",
				text: "Goal-specific requirement",
				status: "open",
				evidenceIds: [],
				createdAt: now,
				updatedAt: now,
			},
		];
		const objectiveId = state === "goal-replaced" ? goalObjectiveId(goal.goalId) : "obj-1";
		const modelBinding = { provider: "openai", modelId: "gpt-4o", thinkingLevel: "off" } as const;
		const originContract: WorkerExecutionContract = {
			schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
			worker: {
				schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
				profile: {
					schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
					profileId: "focused-worktree-writer",
					description: "Focused worktree writer",
					role: "implementer",
					modelPolicy: { mode: "fixed", candidates: [modelBinding] },
					capabilityCeiling: ["filesystem.read", "filesystem.write"],
					toolNames: ["read", "write", "edit"],
					workspacePath: lane1Src,
					readPaths: [lane1Src, lane1Root],
					writePaths: [lane1Src],
					resourceProfileNames: [],
					dispatchProfileIds: [],
					budget: {},
					maxConcurrent: 1,
					leaseTtlMs: 60_000,
					requireIndependentVerification: false,
					createdAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
				},
				modelBinding,
				authority: makeAuthority(lane1Src, [lane1Src, lane1Root], [lane1Src]),
				resourcePointers: [],
			},
		};
		const snapshot = {
			objectives: { [objectiveId]: { objective: { status: "active" } } },
			tasks: {
				"task-1": {
					task: {
						schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
						taskId: "task-1",
						objectiveId,
						description: "Focused worktree task",
						instructions: "Update src files",
						status: "completed",
						acceptanceCriterionIds: ["req-1", "req-2"],
						priority: 1,
						createdAt: "2026-01-01T00:00:00.000Z",
						updatedAt: "2026-01-01T00:00:00.000Z",
					},
					attemptIds: ["attempt-1"],
				},
			},
			attempts: {
				"attempt-1": {
					attemptId: "attempt-1",
					taskId: "task-1",
					status: "completed",
					dispatch: {
						schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
						objectiveId,
						taskId: "task-1",
						attemptId: "attempt-1",
						profileId: "focused-worktree-writer",
						instructions: "Update src files",
						requirementIds: ["req-1", "req-2"],
						executionContract: originContract,
					},
					checkpointIds: [],
					createdAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
				},
			},
			agents: {},
		} as unknown as TaskRuntimeProjection;

		let capturedDispatch: FleetDispatch | undefined;
		const preparing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const stop = new AbortController();
		const retained: Promise<void>[] = [];
		const activity: boolean[] = [];
		const admissions: boolean[] = [];
		const releases: string[] = [];
		const sessionId = "focused-rerun";
		const followUp: WorkerOutcomeFollowUp = new WorkerOutcomeFollowUp({
			sessionId,
			agentDir: checkoutRoot,
			models: { find: () => undefined, isUsingSubscription: () => false },
			settings: () => resolveWorkerOutcomeSettings({ learning: { enabled: false } }),
			recorder: { record: () => undefined, useLadderContext: () => () => {} },
			retainCompletion: (work) => retained.push(work),
			onActivityChanged: () => activity.push(followUp.hasActivity),
			laneAt: async () => ({ isLane: true, root: lane1Root }),
			runtime: {
				getSnapshot: () => snapshot,
				recordEscalationScheduled: () => {},
			} as unknown as DurableTaskRuntime,
			fleet: {
				releasePrepared: (key) => releases.push(key),
				prepare: async (dispatch) => {
					capturedDispatch = dispatch;
					preparing.resolve();
					await release.promise;
					return { kind: "prepared" };
				},
				admit: () => {
					admissions.push(followUp.hasActivity);
					return { kind: "refused", reason: "ceiling", blocker: "capacity_unavailable", detail: "test-stop" };
				},
			},
			goalState: () => (state === "goal-replaced" || state === "other-goal" ? goal : undefined),
			cwd: () => checkoutRoot,
			requirementChecks: {} as HostRequirementChecks,
			signal: stop.signal,
		});
		const outcome: Outcome = {
			v: 1,
			outcomeId: "outcome-task-1-1",
			scope: "lane",
			nodeId: "task-1",
			taskId: "task-1",
			objectiveId,
			generation: 1,
			status: "partial",
			blocker: "requirement_uncovered",
			attribution: "model",
			sourceCodes: ["host_check_failed"],
			coverage: {
				required: ["req-1", "req-2"],
				covered: [{ id: "req-1", by: "requirement_check" }],
				uncovered: [{ id: "req-2", reason: "evidence_failed" }],
			},
			assurance: "host_check",
			artifacts: [],
			changedFiles: ["previous-lane-only.ts"],
			cost: { usd: 0, metered: false, inputTokens: 0, outputTokens: 0 },
			durationMs: 10,
			attempts: [
				{
					attemptId: "attempt-1",
					modelRef: "openai/gpt-4o",
					thinking: "off",
					rung: 0,
					laneStatus: "completed",
					startedAt: "2026-01-01T00:00:00.000Z",
				},
			],
			nextAction: {
				kind: "rerun_uncovered",
				requirementIds: ["req-2"],
				rung: 1,
				modelRef: "openai/gpt-4o",
				thinking: "minimal",
			},
			ladder: { rung: 0, exit: "E14" },
			recordedAt: "2026-01-01T00:00:00.000Z",
		};

		const task = snapshot.tasks["task-1"]!;
		task.outcome = outcome;
		if (state === "truncated" || state === "successor") {
			// The bounded outcome retains only attempt-1. Its instructions already contain the first rung.
			const latest = snapshot.attempts["attempt-1"]!;
			const taskId = state === "successor" ? "task-0" : "task-1";
			const first = { ...latest, taskId, attemptId: "attempt-0", dispatch: { ...latest.dispatch, taskId } };
			snapshot.attempts = { ...snapshot.attempts, "attempt-0": first };
			latest.dispatch.instructions = "Stale retry header\nOriginal task:\nUpdate src files";
			latest.dispatch.requirementIds = ["req-2"];
			if (state === "truncated") task.attemptIds = ["attempt-0", "attempt-1"];
			else {
				snapshot.tasks = {
					...snapshot.tasks,
					[taskId]: { task: { ...task.task, taskId }, attemptIds: ["attempt-0"] },
				};
				task.escalations = [
					{
						outcomeId: "outcome-task-0-1",
						rung: 1,
						signature: "sig-0",
						taskId: "task-1",
						attemptId: latest.attemptId,
						placement: "local",
						modelRef: "openai/gpt-4o",
						thinking: "off",
						supersedesTaskId: taskId,
						scheduledAt: latest.createdAt,
					},
				];
			}
		}
		try {
			publishOutcome(outcome, "another-session");
			expect(followUp.hasActivity).toBe(false);
			publishOutcome(outcome, sessionId);
			expect(activity).toEqual([true]);
			await preparing.promise;
			publishOutcome(outcome, sessionId);
			await retained[1];
			expect(activity).toEqual([true]);
			expect(followUp.hasActivity).toBe(true);
			if (state === "abort") stop.abort();
			if (state === "cancelled") task.task.status = "cancelled";
			if (state === "goal-replaced") goal = { ...goal, goalId: "replacement" };
			if (state === "superseded") task.outcome = { ...outcome, outcomeId: "outcome-task-1-2", generation: 2 };
			if (state === "new-attempt") task.attemptIds = [...task.attemptIds, "attempt-2"];
			expect(followUp.hasActivity).toBe(true);
			release.resolve();
			await Promise.all(retained);
			expect(admissions).toEqual(["current", "truncated", "successor", "other-goal"].includes(state) ? [true] : []);
			// Even the current case refuses at admit, so no case takes ownership of the reservation.
			expect(releases).toEqual([`escalation:${outcome.outcomeId}:r1`]);
			expect(activity).toEqual([true, false]);
		} finally {
			stop.abort();
			release.resolve();
		}
		if (!capturedDispatch?.escalation) throw new Error("expected escalation dispatch to be prepared");

		expect(capturedDispatch.escalation.pinned.freshLaneWorkspace).toBe("src");
		expect(capturedDispatch.escalation.pinned.readScope).toEqual([".", ".."]);
		expect(capturedDispatch.requirementIds).toEqual(["req-1", "req-2"]);
		expect(capturedDispatch.instructions.includes("Goal-specific requirement")).toBe(state === "goal-replaced");
		expect(capturedDispatch.instructions).toContain("Identify why the previous evidence failed");
		expect(capturedDispatch.instructions.split("\nOriginal task:\n")).toEqual([
			expect.any(String),
			"Update src files",
		]);
		expect(capturedDispatch.instructions).not.toContain("Stale retry header");
		expect(capturedDispatch.instructions).not.toContain("previous-lane-only.ts");
		expect(capturedDispatch.instructions).not.toContain("Already met");

		const request = workerRequestForDispatch(capturedDispatch, checkoutRoot);
		const relocated = isolation.relocateRequest(
			request,
			checkoutRoot,
			{ cwd: lane2Root } as ExecutionContext,
			lane2Root,
			checkoutRoot,
		);
		expect(relocated.authority?.path).toBe(lane2Src);
		expect(relocated.authority?.readPaths).toEqual([lane2Src, lane2Root]);
		expect(relocated.authority?.writePaths).toEqual([lane2Src]);

		const placement2 = placementOf(lane2Src, checkoutRoot, { isLane: true, root: lane2Root }, true)!;
		const digest2 = authorityDigest(makeAuthority(lane2Src, [lane2Src, lane2Root], [lane2Src]), placement2);
		expect(digest2).toBe(capturedDispatch.escalation.authorityDigest);
	});

	it("formats retired lane outcomes only when a lane was kept", () => {
		expect(formatRetiredLaneOutcome("w-1", undefined)).toBeUndefined();
		expect(formatRetiredLaneOutcome("w-1", { kind: "released" })).toBeUndefined();
		expect(formatRetiredLaneOutcome("w-1", { kind: "superseded", detail: "other owner" })).toBeUndefined();
		expect(
			formatRetiredLaneOutcome("w-1", {
				kind: "abandoned",
				cause: "uncommitted changes",
				reaper: "worktree_sync release_lane laneKey=lane-1",
				laneKey: "lane-1",
			}),
		).toBe(
			"Worktree lane 'lane-1' was kept after retiring w-1: uncommitted changes (worktree_sync release_lane laneKey=lane-1).",
		);
		expect(
			formatRetiredLaneOutcome("w-1", {
				kind: "abandoned",
				cause: "repository unavailable",
				reaper: "worktree_sync reconcile",
			}),
		).toBe(
			"Worktree lane for this worker was kept after retiring w-1: repository unavailable (worktree_sync reconcile).",
		);
	});
});
