import "../builtin-install.ts";
import "../../../setup-tool-catalog.ts";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { writeHeapSnapshot } from "node:v8";
import { type AssistantMessage, createEmptyUsage } from "@caupulican/pi-ai";
import type { CheckOptions, LockOptions, UnlockOptions } from "proper-lockfile";
import { expect, vi } from "vitest";
import type { AgentSession, AgentSessionEvent } from "../../../../src/core/agent-session.ts";
import { journalSlotOf, readJournal } from "../../../../src/core/cost/semantic-usage-journal.ts";
import { createSessionManagerLedgerPort } from "../../../../src/core/cost/session-ledger-port.ts";
import { resolveSemanticUsageEntry } from "../../../../src/core/cost/usage-records.ts";
import { WorkerConversationStore } from "../../../../src/core/delegation/worker-conversation-store.ts";
import { CONTINUOUS_CHAT_FOREGROUND_QUIET_MS } from "../../../../src/core/memory/continuous-chat-runtime.ts";
import { KNOWLEDGE_JUDGMENT_TOOL_NAME } from "../../../../src/core/memory/knowledge-judgment-runner.ts";
import { servesLaneMemoryFor } from "../../../../src/core/memory/memory-provider.ts";
import type { AgentBindingContract } from "../../../../src/core/orchestration/contracts.ts";
import { sessionCapabilities } from "../../../../src/core/orchestration/session-standing.ts";
import { formatRuleHook, loadRuleHooks } from "../../../../src/core/rule-hooks/rule-hook-catalog.ts";
import { SERIAL_CALL_HINT_PREFIX } from "../../../../src/core/serial-call-hint.ts";
import { getDirectoryResourceProfileInfo } from "../../../../src/core/settings/settings-rules.ts";
import type { Settings } from "../../../../src/core/settings/settings-schema.ts";
import {
	orchestrationSessionDir,
	ownerOrchestrationHome,
	stateFile,
	workerContextForkFile,
	workerProjectSpecializationFile,
} from "../../../../src/core/storage/agent-paths.ts";
import { getSystemOneProviderDriver } from "../../../../src/core/system-one/provider-driver.ts";
import type { ExecutionState } from "../../../../src/core/system-one/types.ts";
import { OPTIONAL_TOOL_INTENT_CUSTOM_TYPE } from "../../../../src/core/tool-applicability-gate.ts";
import { localFileMutationIntentOperations } from "../../../../src/core/tools/file-mutation-intent.ts";
import { isRecordObject } from "../../../../src/core/util/value-guards.ts";
import { RULE_IDS_DETAIL_KEY } from "../../../../src/kernel/session/message-retention.ts";
import type { SessionManager } from "../../../../src/kernel/session/session-manager.ts";
import type { Barrier, ScriptedRequest, ScriptStep } from "../scripted-provider.ts";
import { HARNESS_PROVIDER, text } from "../scripted-provider.ts";
import {
	HARNESS_PROJECT_CWD,
	type HarnessRestartChecks,
	type HarnessWorld,
	type HarnessWorldOptions,
	projectPath,
	runHarnessWorld,
	type SystemOneDecodedRequest,
	withDeadline,
} from "../session-fixture.ts";

/**
 * The real proper-lockfile runs its exclusion and lease logic; only its filesystem is redirected to the
 * active world's virtual fs through the library's own `fs` option, so no lock directory reaches disk.
 * The library's CJS export object is the one production's default import receives, so its functions
 * are rebound in place rather than through an ESM module mock.
 */

export interface ProperLockfile {
	lock(file: string, options?: LockOptions): Promise<() => Promise<void>>;
	lockSync(file: string, options?: LockOptions): () => void;
	unlock(file: string, options?: UnlockOptions): Promise<void>;
	unlockSync(file: string, options?: UnlockOptions): void;
	check(file: string, options?: CheckOptions): Promise<boolean>;
	checkSync(file: string, options?: CheckOptions): boolean;
}

export const lockfileFs: { current: object | undefined } = { current: undefined };
export const properLockfile = createRequire(import.meta.url)("proper-lockfile") as ProperLockfile;
export const bindVirtualFs = <T extends object>(options: T | undefined): T => {
	if (lockfileFs.current === undefined) throw new Error("proper-lockfile used outside a harness world");
	return { ...options, fs: lockfileFs.current } as T;
};
for (const name of ["lock", "lockSync", "unlock", "unlockSync", "check", "checkSync"] as const) {
	const original = properLockfile[name] as (file: string, options?: object) => unknown;
	Object.assign(properLockfile, {
		[name]: (file: string, options?: object) => original(file, bindVirtualFs(options)),
	});
}

// Let the journey report its last trace step before Vitest stops the file.
const JOURNEY_BUDGET_MS = 120_000;
export const JOURNEY_CLEANUP_MS = 10_000;
export const JOURNEY_TIMEOUT_MS = JOURNEY_BUDGET_MS + JOURNEY_CLEANUP_MS;

/**
 * One line per finished journey mode: the heap still in use once its world has closed and the event loop has turned (so the
 * world's last settles have run). When the runner exposes the collector (`--expose-gc`) the figure is taken after a full
 * collection, so it is what the closed world and the production modules still hold; without it the figure is an upper bound.
 * Growth from one line to the next is memory a finished world did not give back. For a retention hunt,
 * `PI_JOURNEY_HEAP_SNAPSHOTS` names a directory that receives a heap snapshot of this moment, for the modes whose label
 * contains `PI_JOURNEY_HEAP_SNAPSHOT_MATCH` (every mode when it is unset).
 */
async function reportHeapAfterClose(label: string): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
	const collect = (globalThis as { gc?: () => void }).gc;
	collect?.();
	const megabytes = Math.round(process.memoryUsage().heapUsed / (1024 * 1024));
	process.stderr.write(
		`[${label}] heap in use after close: ${megabytes} MB${collect ? " (after a full collection)" : ""}\n`,
	);
	const snapshots = process.env.PI_JOURNEY_HEAP_SNAPSHOTS;
	if (snapshots && label.includes(process.env.PI_JOURNEY_HEAP_SNAPSHOT_MATCH ?? "")) {
		writeHeapSnapshot(join(snapshots, `${label.replace(/[^A-Za-z0-9-]+/g, "-")}.heapsnapshot`));
	}
}

/** Age the held attempt past the three-second supervision threshold before its first tool call. */
export function releaseWorkerForSupervision(world: HarnessWorld, gate: Barrier): void {
	expect(world.timers.advance("worker-attempt", 3_100), "the held worker stays within its budget").toBe(0);
	gate.release();
}

/** The provider retries run on their own clock, independent of the durable attempt ladder. */
export function workerProviderRetries(world: HarnessWorld, phase: string) {
	const owner = "worker-provider-retry";
	const clock = world.timers.port(owner);
	const admissions: number[] = [];
	const expected = [clock.now()];
	return {
		check() {
			admissions.push(clock.now());
		},
		async advance() {
			// Production adds up to 20% jitter to each exponential delay.
			for (const [index, base] of [2_000, 4_000].entries()) {
				const label = `${phase} provider retry ${index + 1}`;
				const delay = await withDeadline(world.trace, `${label} armed`, world.timers.whenArmed(owner));
				expect(delay, label).toBeGreaterThanOrEqual(base);
				expect(delay, label).toBeLessThanOrEqual(base * 1.2);
				expect(world.timers.armedDelays(owner), label).toEqual([delay]);
				const deadline = clock.now() + delay;
				expect(world.timers.advance(owner, delay - 1), `${label} cannot fire early`).toBe(0);
				expect(admissions, `${label} has not reached the provider`).toEqual(expected);
				expect(world.timers.advance(owner, 1), `${label} fires at its deadline`).toBe(1);
				expected.push(deadline);
			}
		},
		verify(count: 3 | 4) {
			expect(admissions, `${phase} provider admissions`).toHaveLength(count);
			expect(world.timers.armedDelays(owner), `${phase} leaves no provider retry armed`).toEqual([]);
			expect(admissions.slice(0, 3), `${phase} admissions on the provider retry clock`).toEqual(expected);
		},
	};
}

// Independent worlds in one test draw from the same time budget, leaving time for cleanup.
export function journeyBudget(ms = JOURNEY_BUDGET_MS) {
	return { ms, end: Date.now() + ms };
}

/** Each selected mode runs the complete journey with fresh storage and the same native owners. */
export async function runJourney(
	options: Omit<HarnessWorldOptions, "systemOneEnabled">,
	body: (world: HarnessWorld) => Promise<void>,
	{ ms: budgetMs, end: budgetEnd } = journeyBudget(),
	modes: readonly boolean[] = [true, false],
): Promise<void> {
	const budgetLabel =
		modes.length === 1
			? `the journey's time budget (${budgetMs}ms for System One ${modes[0] ? "on" : "off"})`
			: `the journey's time budget (${budgetMs}ms across both modes)`;
	for (const systemOneEnabled of modes) {
		try {
			await runHarnessWorld(
				{ ...options, name: `${options.name}-system-one-${systemOneEnabled ? "on" : "off"}`, systemOneEnabled },
				async (world) => {
					lockfileFs.current = world.io.nodeFsExports();
					try {
						const remaining = budgetEnd - Date.now();
						if (remaining <= 0) throw new Error(`No time left in ${budgetLabel}`);
						await withDeadline(world.trace, budgetLabel, body(world), remaining);
					} catch (error) {
						// Teardown can wait on the very work that failed; the cause must be visible before it does.
						process.stderr.write(
							`[${options.name} System One ${systemOneEnabled ? "on" : "off"}] ${failureText(error)}\n`,
						);
						throw error;
					}
				},
			);
		} catch (error) {
			throw new Error(`${options.name}, System One ${systemOneEnabled ? "on" : "off"}: ${failureText(error)}`, {
				cause: error,
			});
		} finally {
			// Clear only after every session and store has settled; their cleanup still needs the virtual locks.
			lockfileFs.current = undefined;
			// Per-spy restoration leaves Vitest holding its receiver until the registry is cleared.
			vi.restoreAllMocks();
			vi.clearAllMocks();
			await reportHeapAfterClose(`${options.name} System One ${systemOneEnabled ? "on" : "off"}`);
		}
	}
}

export const LIMITS_PATH = projectPath("src", "limits.ts");
export const E0_SRC_PATH = projectPath("src");
/** The two raw deltas a read path streams as: the first ends inside the directory name, the second starts at its separator. */
export const E0_FIRST_DELTA = JSON.stringify({ path: E0_SRC_PATH }).slice(0, -2);
export const E0_SECOND_DELTA = `${JSON.stringify(LIMITS_PATH.slice(E0_SRC_PATH.length)).slice(1, -1)}"}`;
export const TASK_REQUEST = `Read ${LIMITS_PATH}, change MAX_RETRIES from 3 to 5, and remember that I prefer tabs over spaces.`;
export const FOLLOW_UP_REQUEST = "Also keep the tab preference in mind.";

/** One production reference captured at module evaluation; every world must route it to its own tree. */
export const CAPTURED_ACCESS = localFileMutationIntentOperations.access;

/**
 * The summarizer's scripted checkpoint. Production verifies it against the session's facts (read/edited files,
 * mandatory rules, open problems and done actions). The owner request remains in the retained tail.
 */
export const COMPACTION_SUMMARY = [
	"## Active Task",
	"(none)",
	"",
	"### Mandatory Rules",
	"(none)",
	"",
	"## Working Set",
	`- ${LIMITS_PATH} — EDIT`,
	"",
	"## Files",
	`- ${LIMITS_PATH}`,
	"",
	"## Open Problems",
	"(none)",
	"",
	"## Done",
	`1. READ ${LIMITS_PATH}`,
	`2. EDIT ${LIMITS_PATH}`,
	"3. MEMORY saved the owner's tab preference to USER.md",
	"",
	"## Key Decisions",
	"- MAX_RETRIES is set to 5 as the owner asked.",
	"",
	"## Constraints & Preferences",
	"- The owner prefers tabs over spaces.",
	"",
	"## Critical Context",
	`- ${LIMITS_PATH} holds MAX_RETRIES = 5 after the edit.`,
].join("\n");

/**
 * The orchestration root's checkpoint while its verification obligation is open: the file it edited, the revision it
 * left failing, and the actions it took. Production verifies the recall of these facts before it accepts the checkpoint.
 */
export const CHECKPOINT_SUMMARY = [
	"## Active Task",
	"User: Retire the checks and check completion again.",
	"",
	"### Mandatory Rules",
	"(none)",
	"",
	"## Working Set",
	`- ${LIMITS_PATH} — EDIT`,
	"",
	"## Files",
	`- ${LIMITS_PATH}`,
	"",
	"## Open Problems",
	"- The vitest run at MAX_RETRIES = 4 failed; its verification obligation is still open.",
	"",
	"## Done",
	`1. EDIT ${LIMITS_PATH} to MAX_RETRIES = 4`,
	"2. BASH the vitest run failed at MAX_RETRIES = 4",
	"",
	"## Key Decisions",
	"- MAX_RETRIES is set to 4 for the revision check.",
	"",
	"## Constraints & Preferences",
	"(none)",
	"",
	"## Critical Context",
	`- ${LIMITS_PATH} holds MAX_RETRIES = 4 at the checkpoint.`,
].join("\n");

/**
 * The control-plane bundle's entries: the path module decides containment (relative, never a separator-suffixed prefix, so Windows
 * separators classify the same way), lease directories are excluded by path component, and SQLite files by name.
 */
export function bundleEntries(entries: ReadonlyMap<string, string>, bundleDir: string): Array<[string, string]> {
	const selected: Array<[string, string]> = [];
	for (const [path, content] of entries) {
		const within = relative(bundleDir, path);
		if (within === "" || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) continue;
		if (within.split(sep).includes(".leases")) continue;
		if (/\.(sqlite|db)(-wal|-shm|-journal)?$/.test(path)) continue;
		selected.push([path, content]);
	}
	return selected;
}

/** Where one worker's own files live, beyond its parent's bundle: its conversation, its specialization and its birth context. */
export interface OwnedWorkerFiles {
	readonly sessionFile: string;
	readonly specializationKey: string | undefined;
	readonly birth: { readonly identityDigest: string; readonly contentDigest: string } | undefined;
}

/** One worker's owned files, read from its conversation as it stands. Read it once, before the cut. */
export function ownedWorkerFiles(
	world: HarnessWorld,
	agent: Pick<AgentBindingContract, "agentId" | "resumeContext" | "contextOrigin">,
): OwnedWorkerFiles {
	const sessionFile = agent.resumeContext.sessionFile;
	if (sessionFile === undefined) throw new Error(`no session file for ${agent.agentId}`);
	const store = new WorkerConversationStore();
	const options = {
		agentDir: world.agentDir,
		orchestrationHome: ownerOrchestrationHome(world.agentDir),
		resumeContext: agent.resumeContext,
		expectedLogicalAgentId: agent.contextOrigin?.logicalAgentId ?? agent.agentId,
	};
	return {
		sessionFile,
		specializationKey: store.getProjectContextBinding(options)?.specializationKey,
		birth: store.open(options).getBirthContextForkReference(),
	};
}

const OWNED_MANIFEST_MAX_FILES = 512;
const OWNED_MANIFEST_MAX_BYTES = 8 * 1024 * 1024;

/**
 * The files a crash cut captures and restores for one root session, bounded and explicit: its session file, the control-plane
 * bundle of this parent (without SQLite files or live lease markers), and each worker's session file and sidecar, the
 * specialization file its project-context binding names and the birth fork file its conversation names. Each call reads the
 * files as they are now; a missing optional file is absent; a cap breach fails.
 */
export function ownedFilesManifest(
	world: HarnessWorld,
	owner: { readonly sessionFile: string; readonly sessionId: string },
	workers: readonly OwnedWorkerFiles[],
): () => Map<string, string> {
	return () => {
		const entries = world.io.fileEntries();
		const selected = new Map<string, string>();
		const take = (path: string): void => {
			const content = entries.get(path);
			if (content !== undefined) selected.set(path, content);
		};
		take(owner.sessionFile);
		for (const [path, content] of bundleEntries(
			entries,
			orchestrationSessionDir(ownerOrchestrationHome(world.agentDir), owner.sessionId),
		)) {
			selected.set(path, content);
		}
		for (const worker of workers) {
			take(worker.sessionFile);
			take(`${worker.sessionFile}.worker.json`);
			if (worker.specializationKey !== undefined) {
				take(workerProjectSpecializationFile(ownerOrchestrationHome(world.agentDir), worker.specializationKey));
			}
			if (worker.birth !== undefined) {
				take(
					workerContextForkFile(
						ownerOrchestrationHome(world.agentDir),
						owner.sessionId,
						worker.birth.identityDigest,
						worker.birth.contentDigest,
					),
				);
			}
		}
		const bytes = [...selected.values()].reduce((sum, content) => sum + Buffer.byteLength(content), 0);
		if (selected.size > OWNED_MANIFEST_MAX_FILES || bytes > OWNED_MANIFEST_MAX_BYTES) {
			throw new Error(`the owned-files manifest exceeds its caps: ${selected.size} files, ${bytes} bytes`);
		}
		return selected;
	};
}

/** A session file that is already written, so a notice is saved when it is observed. */
export function flushedSessionManager(world: HarnessWorld, agentDir: string, cwd?: string): SessionManager {
	const manager = world.createSessionManager(agentDir, cwd);
	const model = world.provider.model("root");
	manager.appendMessage({ role: "user", content: "Hello.", timestamp: Date.now() });
	manager.appendMessage({
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [{ type: "text", text: "Hello." }],
		usage: createEmptyUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
	});
	return manager;
}

/** Every message of a failure, including the members of an aggregate, so a wrapped diagnostic is still matched. */
export function failureText(error: unknown): string {
	if (error instanceof AggregateError) return error.errors.map(failureText).join(" | ");
	return error instanceof Error ? error.message : String(error);
}

/** A crash cut's assertions (`HarnessWorld.restart`), in step order; `disposed` names the old owner's clean disposal. */
export function crashCutChecks(disposed: string): HarnessRestartChecks {
	return {
		disposed: (result) => expect(result, disposed).toBeUndefined(),
		transport: (failures) => expect(failures, "no transport callback failed during the old owner's life").toEqual([]),
		restored: (files, capture) => expect(files, "the cut restores exactly the captured owned files").toEqual(capture),
	};
}

/** Counters of the E0 stages a bound request actually carried, read by the journey after its integrate turn. */
export interface E0Counters {
	preflight: number;
	postflight: number;
	toolGate: number;
	preflightEvidence: number;
	postflightEvidence: number;
	/** Completion preflight rows (evidence_view) that carry the admitted integration observation. */
	integrationPreflightRows: number;
	/** Completion postflight rows (new_evidence) that carry the admitted integration observation. */
	integrationPostflightRows: number;
	/** Completion outcome_evidence rows that select the admitted integration observation by id, text and trust. */
	completionOutcomeRows: number;
	/** Completion verification_matrix rows bound one-to-one to the store's verification runs. */
	verificationRows: number;
	/** Completion requests that carry an acceptance_matrix field: a branch count, so an empty matrix is still proven transported. */
	acceptanceMatrixRequests: number;
	/** Completion requests that carry a verification_matrix field: a branch count, so an empty matrix is still proven transported. */
	verificationMatrixRequests: number;
}

export function zeroE0Counters(): E0Counters {
	return {
		preflight: 0,
		postflight: 0,
		toolGate: 0,
		preflightEvidence: 0,
		postflightEvidence: 0,
		integrationPreflightRows: 0,
		integrationPostflightRows: 0,
		completionOutcomeRows: 0,
		verificationRows: 0,
		acceptanceMatrixRequests: 0,
		verificationMatrixRequests: 0,
	};
}

/**
 * Binds one admitted System One request of an explicit root turn to the native store and the session's message count, before its
 * answer. The stage is the state shape: the tool gate carries tool_request, postflight carries last_action, preflight carries
 * current_step.action_class. Ids and trust are compared with the store's own fresh observations; redacted text and locator are not
 * compared, since the test holds no independent redaction output. Requests of any other shape bind nothing and count nothing.
 */
export function bindE0Request(
	request: SystemOneDecodedRequest,
	snapshot: ExecutionState,
	messageCount: number,
	counters: E0Counters,
): void {
	if (!isRecordObject(request.state)) throw new Error("the E0 request carries no state record");
	const state = request.state;
	const fresh = new Map(snapshot.observations.filter((o) => o.freshness === "fresh").map((o) => [o.id, o] as const));
	const activeStep = snapshot.plan.steps.find((step) => step.status === "active");
	const stepGoal = activeStep?.goal ?? snapshot.objective.normalized_goal;
	const bindEvidence = (rows: unknown, label: string, requireTrust: boolean): number => {
		if (!Array.isArray(rows)) throw new Error(`the E0 ${label} is not a list`);
		for (const row of rows) {
			if (!isRecordObject(row) || typeof row.id !== "string") throw new Error(`the E0 ${label} row carries no id`);
			const observation = fresh.get(row.id);
			if (observation === undefined)
				throw new Error(`the E0 ${label} row ${row.id} is not a fresh store observation`);
			if (requireTrust && row.trust !== observation.source.trust) {
				throw new Error(`the E0 ${label} row ${row.id} trust differs from its store observation`);
			}
		}
		return rows.length;
	};
	if ("tool_request" in state) {
		// Goal-only current step: present exactly when the store holds an active step or a normalized goal to act on.
		const current = state.current_step;
		if ((current !== undefined) !== stepGoal.trim().length > 0) {
			throw new Error("the E0 tool gate's current step disagrees with the store's active goal intent");
		}
		if (current !== undefined && (!isRecordObject(current) || Object.keys(current).join(",") !== "goal")) {
			throw new Error("the E0 tool gate's current step is not goal-only");
		}
		counters.toolGate += 1;
		return;
	}
	if ("last_action" in state) {
		if (!isRecordObject(state.current_step) || state.current_step.id !== String(messageCount)) {
			throw new Error(`the E0 postflight step id is not the admitted boundary ${messageCount}`);
		}
		counters.postflight += 1;
		counters.postflightEvidence += bindEvidence(state.new_evidence, "new_evidence", false);
		return;
	}
	if (isRecordObject(state.current_step) && "action_class" in state.current_step) {
		if (state.current_step.id !== String(messageCount + 1)) {
			throw new Error(`the E0 preflight step id is not the admitted boundary ${messageCount + 1}`);
		}
		counters.preflight += 1;
		counters.preflightEvidence += bindEvidence(state.evidence_view, "evidence_view", true);
	}
}

/**
 * Completion relations of one admitted completion request, bound to the native store and the goal's requirements. Each request that
 * carries a matrix field counts once for that field, so an empty matrix is proven transported by its branch count. When the acceptance
 * matrix is transported, each row must name the native store criterion and the native goal requirement of the same id, with the store's
 * required, status and evidence ids, and the requirement's text. The selected outcome row for the integration observation must be the
 * criterion of the requirement that cites the admitted integration evidence, and carry that requirement's text and the producing tool's
 * command and observed output. The model's evidence summary cannot substitute for that observation.
 * The verification matrix, when transported, must name exactly the store's runs by id, status and covered acceptance ids.
 */
export function bindE0Completion(
	request: SystemOneDecodedRequest,
	snapshot: ExecutionState,
	requirements: readonly { readonly id: string; readonly text: string; readonly evidenceIds: readonly string[] }[],
	integration: { readonly id: string; readonly uri?: string },
	counters: E0Counters,
	verification: { readonly command: string; readonly output: string },
): void {
	if (!isRecordObject(request.state)) return;
	const state = request.state;
	const observation = snapshot.observations.find(
		(o) =>
			o.freshness === "fresh" && o.source.content_hash === integration.id && o.source.locator === integration.uri,
	);
	if (observation === undefined) return;
	const observed = [
		`Tool bash, receipt ${integration.uri}, completed successfully.`,
		`Operation: ${verification.command}`,
		`Observed output: ${verification.output}`,
	].join("\n");
	if (Array.isArray(state.acceptance_matrix)) {
		counters.acceptanceMatrixRequests += 1;
		for (const row of state.acceptance_matrix) {
			const native = isRecordObject(row)
				? snapshot.objective.acceptance_criteria.find((c) => c.id === row.id)
				: undefined;
			const requirement = isRecordObject(row) ? requirements.find((r) => r.id === row.id) : undefined;
			expect(
				isRecordObject(row) &&
					native !== undefined &&
					requirement !== undefined &&
					row.required === native.required &&
					row.status === native.status &&
					JSON.stringify(row.evidence_ids) === JSON.stringify(native.evidence_ids) &&
					row.text === requirement.text,
				"each transported acceptance row is the native criterion of its native requirement",
			).toBe(true);
		}
	}
	if (Array.isArray(state.outcome_evidence)) {
		if (!Array.isArray(state.evidence)) throw new Error("the completion request carries no evidence table");
		for (const outcome of state.outcome_evidence) {
			if (!isRecordObject(outcome) || !Array.isArray(outcome.evidence)) continue;
			for (const reference of outcome.evidence) {
				if (!isRecordObject(reference) || typeof reference.id !== "string" || Object.keys(reference).length !== 1) {
					throw new Error("the completion outcome evidence is not an id-only reference");
				}
				const matches = state.evidence.filter((item) => isRecordObject(item) && item.id === reference.id);
				const item = matches[0];
				if (matches.length !== 1 || !isRecordObject(item)) {
					throw new Error(`the completion evidence reference ${reference.id} does not resolve uniquely`);
				}
				if (item.id !== observation.id) continue;
				expect(item.text, "the selected integration row carries its actual command and observed output").toBe(
					observed,
				);
				expect(item.trust, "the selected integration row carries its store trust").toBe(observation.source.trust);
				expect(
					observation.source.locator,
					"the selected integration observation is the verify-integration-1 receipt",
				).toBe("verify-integration-1");
				const citing = requirements.find((r) => r.evidenceIds.includes(integration.id));
				expect(
					citing !== undefined && outcome.criterion_id === citing.id && outcome.text === citing.text,
					"the selected integration row is the criterion of the native requirement that cites the admitted evidence",
				).toBe(true);
				counters.completionOutcomeRows += 1;
			}
		}
	}
	if (Array.isArray(state.verification_matrix)) {
		counters.verificationMatrixRequests += 1;
		const runs = snapshot.verification;
		expect(
			state.verification_matrix.length,
			"the transported verification matrix names exactly the store's runs",
		).toBe(runs.length);
		for (const row of state.verification_matrix) {
			const run = isRecordObject(row) ? runs.find((candidate) => candidate.id === row.id) : undefined;
			expect(
				run !== undefined && isRecordObject(row) && row.status === run.status,
				"each transported verification row matches its store run by id and status",
			).toBe(true);
			expect(
				isRecordObject(row) &&
					JSON.stringify(row.covers_acceptance_ids) === JSON.stringify(run?.covers_acceptance_ids),
				"each transported verification row covers the store run's acceptance ids",
			).toBe(true);
			counters.verificationRows += 1;
		}
	}
}

/**
 * Decoded-request oracle for an owner-input phase. The owner words System One classifies must be the phase's own
 * inputs, the screened messages must be the owner's queued messages, and the previous intent must be the one the
 * session's latest persisted entry holds. Every expected value comes from scenario literals and native entries,
 * never from the projector under test. A request the oracle rejects fails the journey before any answer is sent.
 */
export function expectOwnerWords(input: {
	readonly sessionManager: () => SessionManager;
	readonly userRequests?: readonly string[];
	readonly ownerMessages?: readonly string[];
	readonly optionalToolNames: readonly string[];
}): (request: SystemOneDecodedRequest) => void {
	return (request) => {
		const state = request.state as Record<string, unknown>;
		if ("user_request" in state) {
			if (input.userRequests === undefined || !input.userRequests.includes(state.user_request as string)) {
				throw new Error(
					`user_request is not one of the phase's owner inputs: ${JSON.stringify(state.user_request)}`,
				);
			}
			// A judgment into the committed chain appends a paused entry before it classifies, and a queued input's staged
			// judgment appends nothing, so the expected previous intent is the newest entry that is classified: the native
			// ledger the intake continues from.
			let classifiedTask: string | null = null;
			for (const entry of input.sessionManager().getEntries()) {
				if (entry.type !== "custom" || entry.customType !== OPTIONAL_TOOL_INTENT_CUSTOM_TYPE) continue;
				const data = entry.data;
				if (typeof data === "object" && data !== null && "status" in data && data.status === "classified") {
					classifiedTask = "taskRequest" in data && typeof data.taskRequest === "string" ? data.taskRequest : null;
				}
			}
			const previous = state.previous_optional_tool_intent;
			const previousTask =
				typeof previous === "object" && previous !== null && "taskRequest" in previous
					? previous.taskRequest
					: null;
			if (previousTask !== classifiedTask) {
				throw new Error(
					`previous_optional_tool_intent is not the session's classified intent: ${JSON.stringify(previousTask)}`,
				);
			}
			const tools = Array.isArray(state.optional_tools) ? state.optional_tools : [];
			const names = tools.map((tool) =>
				typeof tool === "object" && tool !== null ? (tool as { toolName?: unknown }).toolName : undefined,
			);
			if (JSON.stringify(names) !== JSON.stringify(input.optionalToolNames)) {
				throw new Error(
					`optional_tools carries ${JSON.stringify(names)}, expected ${JSON.stringify(input.optionalToolNames)}`,
				);
			}
		}
		if ("owner_messages" in state) {
			if (JSON.stringify(state.owner_messages) !== JSON.stringify(input.ownerMessages)) {
				throw new Error(
					`owner_messages is ${JSON.stringify(state.owner_messages)}, expected ${JSON.stringify(input.ownerMessages)}`,
				);
			}
		}
	};
}

/** One line per tool result the production loop recorded, so an assertion failure names the failing call. */
/** The shape a persisted worker conversation line carries: a bare message or an entry that wraps one. */
export interface WireRecord {
	readonly role?: string;
	readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string; readonly id?: string }>;
}

/** The assistant text persisted in the admitted worker conversation for the message that carries one call id. */
export function persistedGenerationText(
	world: {
		readonly io: {
			fileEntries(): ReadonlyMap<string, string>;
			readFileSync(path: string, encoding: "utf8"): unknown;
		};
	},
	callId: string,
	file?: string,
): string {
	const sources: Array<readonly [string, string]> =
		file === undefined
			? [...world.io.fileEntries()].filter(
					([path]) => path.includes("worker-conversations") && path.endsWith(".jsonl"),
				)
			: [[file, String(world.io.readFileSync(file, "utf8"))]];
	for (const [, content] of sources) {
		for (const line of content.split("\n")) {
			if (!line.includes(callId)) continue;
			const entry = JSON.parse(line) as { readonly message?: WireRecord } & WireRecord;
			const record: WireRecord = entry.message ?? entry;
			if (
				record.role === "assistant" &&
				record.content?.some((block) => block.type === "toolCall" && block.id === callId)
			) {
				return (record.content ?? []).map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
			}
		}
	}
	throw new Error(`no persisted assistant message carries ${callId}`);
}

/** One persisted conversation record: a bare message, or the entry that wraps one. */
export interface ConversationRecord {
	readonly role?: string;
	readonly toolCallId?: string;
	readonly isError?: boolean;
}

export function toolOutcomes(session: AgentSession): string {
	return session.messages
		.flatMap((message) => {
			if (message.role !== "toolResult") return [];
			const text = message.content.map((block) => (block.type === "text" ? block.text : block.type)).join(" ");
			return [`${message.toolName} isError=${message.isError}: ${text.slice(0, 900)}`];
		})
		.join("\n");
}

/** Text of every `delegate` tool result the session recorded, in order (structured, not line-prefix matched). */
export function delegateResultTexts(session: AgentSession): string[] {
	return session.messages.flatMap((message) => {
		if (message.role !== "toolResult" || message.toolName !== "delegate") return [];
		return [message.content.map((block) => (block.type === "text" ? block.text : block.type)).join("\n")];
	});
}

/**
 * The stable agent ids of the workers that START receipts in `request` assign to `track` (their effective model), in
 * transcript order. A receipt is read from its structured details (a start result carries `agentId` and `modelRef` and no
 * `action`), not from its text: context GC rewrites a stale tool result of at least 1,200 characters (a receipt that lists
 * idle specialists is that long) into a stub on a grid of absolute message positions, which drops the text but keeps the
 * details. The text is read only for a receipt whose details are absent.
 */
function startedAgentIdsForTrack(request: ScriptedRequest, track: string): string[] {
	const modelRef = `${HARNESS_PROVIDER}/${track}`;
	const textPattern = new RegExp(`stable agentId (\\S+?),[^\\n]*effective model ${modelRef}\\b`, "g");
	const ids: string[] = [];
	for (const message of request.context.messages) {
		if (message.role !== "toolResult" || message.toolName !== "delegate") continue;
		const details: unknown = message.details;
		if (isRecordObject(details) && details.started === true && details.action === undefined) {
			if (typeof details.agentId === "string" && details.modelRef === modelRef) ids.push(details.agentId);
			continue;
		}
		for (const block of message.content) {
			if (block.type !== "text") continue;
			for (const match of block.text.matchAll(textPattern)) if (match[1]) ids.push(match[1]);
		}
	}
	return ids;
}

/**
 * What a promise rejects with, as plain data (its message and its `code`), or undefined when it resolves. A leg asserts on this
 * instead of handing the promise to `expect(...).rejects`: the test runner keeps every promise it is given until the whole test
 * ends, and a rejected Error keeps the frames it was thrown through reachable for as long, so one such assertion holds a closed
 * session and its world in memory through every later phase.
 */
export async function rejectionOf(
	work: Promise<unknown>,
): Promise<{ readonly message: string; readonly code?: unknown } | undefined> {
	return work.then(
		() => undefined,
		(error: unknown) => {
			const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
			return {
				message: error instanceof Error ? error.message : String(error),
				...(code !== undefined ? { code } : {}),
			};
		},
	);
}

/**
 * The identity one `delegate start` call answered with, read from its tool result. A start answers before its attempt reaches
 * `running` (the lease and the worker's first request follow on later turns), so a leg takes the worker's identity from the
 * start's own answer and never from a scan for a running attempt. The stable agent id is the agent's, or the task's lane id
 * for a fresh worker, as the start's text states it. A call that did not start a worker fails here with what it answered.
 */
export function startedIdentity(session: AgentSession, toolCallId: string): { agentId: string; laneId: string } {
	const message = session.messages.find(
		(candidate) => candidate.role === "toolResult" && candidate.toolCallId === toolCallId,
	);
	if (message?.role !== "toolResult") throw new Error(`delegate call ${toolCallId} has not answered`);
	const details = message.details as { started?: unknown; agentId?: unknown; laneId?: unknown } | undefined;
	if (details?.started !== true || typeof details.laneId !== "string") {
		throw new Error(`delegate call ${toolCallId} started no worker: ${JSON.stringify(message.content)}`);
	}
	return {
		agentId: typeof details.agentId === "string" ? details.agentId : details.laneId,
		laneId: details.laneId,
	};
}

export function agentIdForTrack(request: ScriptedRequest, track: string): string {
	const id = startedAgentIdsForTrack(request, track)[0];
	if (id === undefined) throw new Error(`No started agent is running on track ${track} in the projected request`);
	return id;
}

/** The raw source mailbox's reply acknowledgements, narrowed from the unknown record (no cast, no any). */
export function rawReplyAcknowledgements(mailbox: unknown): unknown[] {
	if (typeof mailbox !== "object" || mailbox === null || !("replyAcknowledgements" in mailbox)) {
		throw new Error("the raw source mailbox carries no reply acknowledgements");
	}
	const list: unknown = mailbox.replyAcknowledgements;
	if (!Array.isArray(list)) throw new Error("the raw source reply acknowledgements are not a list");
	const values: unknown[] = list;
	return values;
}

/** The raw source mailbox's receipt for one request message, narrowed from the unknown record (no cast, no any). */
export function rawReplyReceiptOf(mailbox: unknown, requestMessageId: string): unknown {
	if (typeof mailbox !== "object" || mailbox === null || !("messages" in mailbox)) {
		throw new Error("the raw source mailbox carries no messages");
	}
	const list: unknown = mailbox.messages;
	if (!Array.isArray(list)) throw new Error("the raw source messages are not a list");
	const messages: unknown[] = list;
	for (const candidate of messages) {
		if (
			typeof candidate === "object" &&
			candidate !== null &&
			"messageId" in candidate &&
			candidate.messageId === requestMessageId
		) {
			return "replyReceipt" in candidate ? candidate.replyReceipt : undefined;
		}
	}
	throw new Error(`the raw source mailbox holds no message ${requestMessageId}`);
}

/** The most recent stable agent id production assigned to a worker on `track` (the one a later start created). */
export function latestAgentIdForTrack(request: ScriptedRequest, track: string): string {
	const id = startedAgentIdsForTrack(request, track).at(-1);
	if (id === undefined) throw new Error(`No started agent is running on track ${track} in the projected request`);
	return id;
}

/**
 * Native settlement facts at one boundary, read through owner getters that neither admit nor recover work: the goal record, the task runtime projection,
 * foreground activity, streaming flags, the pending idle continuation timers, the resource snapshot, and the durable retire
 * receipts. It never calls `getLaneRecords`, `getSessionWorkState` or `getGoalRuntimeSnapshot`: those reach the worker recovery
 * coordinator (`WorkerDelegationController.getRecords` runs `recovery.recover()` while the delegate tool is active), so a read
 * through them is not passive. The task and resource getters may refresh or compact their storage, so the read is not zero IO.
 */
export function settlementFacts(
	session: AgentSession,
	sessionManager: SessionManager,
	autonomy: { readonly maxStallTurns: number; readonly goalAutoContinue: boolean },
) {
	const goal = session.getGoalStateSnapshot();
	const runtime = session.backgroundLanes.getTaskRuntimeSnapshot();
	return structuredClone({
		goal: goal && {
			goalId: goal.goalId,
			status: goal.status,
			revision: goal.revision,
			progressRevision: goal.progressRevision,
			stallTurns: goal.stallTurns,
			blockedReason: goal.blockedReason,
			continuationTurnsUsed: goal.continuationTurnsUsed,
			requirementCount: goal.requirements.length,
		},
		goalAutoContinueSetting: autonomy.goalAutoContinue,
		maxStallTurns: autonomy.maxStallTurns,
		pendingIdleContinuation: session.backgroundLanes.hasPendingIdleContinuation(),
		foregroundActivity: session.getForegroundActivity(),
		streaming: {
			isStreaming: session.isStreaming,
			isCompacting: session.isCompacting,
			isRetrying: session.isRetrying,
		},
		attempts: Object.values(runtime?.attempts ?? {}).map((attempt) => ({
			attemptId: attempt.attemptId,
			taskId: attempt.taskId,
			agentId: attempt.agentId,
			status: attempt.status,
			reasonCode: attempt.reasonCode,
			result:
				attempt.result === undefined
					? null
					: {
							status: attempt.result.status,
							reasonCode: attempt.result.reasonCode,
							nextAction: attempt.result.nextAction,
							artifacts: attempt.result.artifacts.map((artifact) => ({
								uri: artifact.uri,
								digest: artifact.digest,
								sizeBytes: artifact.sizeBytes,
							})),
						},
		})),
		agents: Object.values(runtime?.agents ?? {}).map((agent) => ({ agentId: agent.agentId, status: agent.status })),
		// The current branch, not the live context: a compaction removes superseded tool results from `session.messages`.
		retireReceipts: sessionManager.getBranch().flatMap((entry) => {
			if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "delegate")
				return [];
			const details = entry.message.details as { action?: unknown } | undefined;
			if (details?.action !== "retire") return [];
			return [
				{
					toolCallId: entry.message.toolCallId,
					isError: entry.message.isError,
					text: entry.message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
					details: entry.message.details,
				},
			];
		}),
		resources: session.getResourceSnapshot(),
	});
}

/** Tool results the production loop recorded after the latest assistant turn: the outcomes this step answers. */
/**
 * The lanes a `worktree_sync` status reports: lane key and checkout path, plus the bound agent when one is bound; the credential guard keeps the `laneKey` key readable and retains independent secret-value redaction.
 */
export function lanesOf(
	details: unknown,
): Array<{ readonly laneKey: string; readonly worktreePath: string; readonly boundLaneId?: string }> {
	if (typeof details !== "object" || details === null || !("lanes" in details) || !Array.isArray(details.lanes)) {
		throw new Error("the status details carry no lanes");
	}
	return details.lanes.map((lane: unknown) => {
		if (
			typeof lane !== "object" ||
			lane === null ||
			!("laneKey" in lane) ||
			typeof lane.laneKey !== "string" ||
			!("worktreePath" in lane) ||
			typeof lane.worktreePath !== "string"
		) {
			throw new Error("a status lane carries no laneKey or worktreePath");
		}
		const bound = "boundLaneId" in lane && typeof lane.boundLaneId === "string" ? lane.boundLaneId : undefined;
		return bound === undefined
			? { laneKey: lane.laneKey, worktreePath: lane.worktreePath }
			: { laneKey: lane.laneKey, worktreePath: lane.worktreePath, boundLaneId: bound };
	});
}

/** Evidence ids the host reported in goal results, in the order the transcript shows them. */
/** The requirement text the goal admits in the mixed case; the criterion statement a completion request carries names it. */
export const COMPLETION_REQUIREMENT_TEXT = "MAX_RETRIES equals 5 and the late module lands";
/** The statement prefix of the unsettled-item family for a statement that a change helps achieve a requirement. */
export const CRITERION_STATEMENT_PREFIX = "This change helps achieve: ";

/** The evidence ids the goal ledger admitted, read from the durable goal results of a session branch. */
export function durableGoalEvidenceIds(sessionManager: SessionManager): string[] {
	const ids: string[] = [];
	for (const entry of sessionManager.getBranch()) {
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "goal")
			continue;
		for (const match of JSON.stringify(entry.message.content).matchAll(/ev-[0-9a-f]+/g)) {
			if (!ids.includes(match[0])) ids.push(match[0]);
		}
	}
	return ids;
}

/**
 * The evidence key a `shows_*` question of item `index` names. Items whose redacted evidence is identical share one
 * evidence key, so the payload carries that evidence once; the first such item's key holds it.
 */
export function evidenceKeyOf(request: SystemOneDecodedRequest, index: string): string | undefined {
	const raw =
		request.questions[`shows_true_${index}`]?.instructions ?? request.questions[`shows_false_${index}`]?.instructions;
	const instructions = typeof raw === "string" ? raw : "";
	return /`(e\d+)`/.exec(instructions)?.[1];
}

/**
 * The unsettled-item family of a completion request carries `sN` statements and `eK` evidence; each `shows_*` question names
 * one statement and the evidence key that holds its evidence (items with identical evidence share a key). Before any answer:
 * every named pair must be carried, a criterion statement must name the admitted requirement text, and any evidence a
 * statement cites must be an admitted evidence id. Returns how many statements cite admitted evidence.
 */
export function checkCompletionItems(
	request: SystemOneDecodedRequest,
	native: { readonly requirementText: string; readonly evidenceIds: readonly string[] },
): number {
	const state = request.state as Record<string, unknown>;
	for (const [id, question] of Object.entries(request.questions)) {
		const shown = /^shows_(?:true|false)_(\d+)$/.exec(id);
		if (shown === null) continue;
		const index = shown[1];
		const instructions = typeof question.instructions === "string" ? question.instructions : "";
		const evidenceKey = /`(e\d+)`/.exec(instructions)?.[1];
		if (!instructions.includes(`\`s${index}\``) || evidenceKey === undefined) {
			throw new Error(`question ${id} does not name s${index} and an evidence key in its instructions`);
		}
		if (typeof state[`s${index}`] !== "string" || typeof state[evidenceKey] !== "string") {
			throw new Error(`question ${id} names s${index} and ${evidenceKey}, which the decoded state does not carry`);
		}
	}
	let checked = 0;
	for (const [key, statement] of Object.entries(state)) {
		if (!/^s\d+$/.test(key) || typeof statement !== "string") continue;
		const evidenceKey = evidenceKeyOf(request, key.slice(1)) ?? `e${key.slice(1)}`;
		const evidence = state[evidenceKey];
		if (
			statement.startsWith(CRITERION_STATEMENT_PREFIX) &&
			statement !== `${CRITERION_STATEMENT_PREFIX}${native.requirementText}.`
		)
			throw new Error(`statement ${key} does not name the native requirement: ${statement}`);
		if (typeof evidence !== "string") throw new Error(`statement ${key} has no evidence ${evidenceKey}`);
		const cited = [...evidence.matchAll(/^(ev-[0-9a-f]+):/gm)].map((match) => match[1] ?? "");
		if (cited.some((id) => !native.evidenceIds.includes(id))) {
			throw new Error(`${evidenceKey} cites evidence the goal never admitted: ${cited.join(", ")}`);
		}
		// A statement that cites admitted evidence is linked; a change may cite none.
		if (cited.length > 0) checked += 1;
	}
	return checked;
}

/**
 * Each cited evidence line's marker must agree with the native ledger's verified flag: `[verified]` exactly when the ledger holds the
 * evidence verified, `[unverified summary]` otherwise. Returns how many markers it checked; a disagreement throws.
 */
export function checkEvidenceMarkers(request: SystemOneDecodedRequest, ledger: ReadonlyMap<string, boolean>): number {
	const state = request.state as Record<string, unknown>;
	let checked = 0;
	for (const [key, value] of Object.entries(state)) {
		if (!/^e\d+$/.test(key) || typeof value !== "string") continue;
		for (const match of value.matchAll(/^(ev-[0-9a-f]+):\s*(\[verified\]|\[unverified summary\])/gm)) {
			const id = match[1] ?? "";
			const verified = ledger.get(id);
			if (verified === undefined) throw new Error(`${key} cites ${id}, which the ledger does not hold`);
			if ((match[2] === "[verified]") !== verified) {
				throw new Error(`${key} marks ${id} as ${match[2]}, but the ledger verified flag is ${verified}`);
			}
			checked += 1;
		}
	}
	return checked;
}

export function evidenceIdsOf(request: ScriptedRequest): string[] {
	const ids: string[] = [];
	for (const message of request.context.messages) {
		if (message.role !== "toolResult" || message.toolName !== "goal") continue;
		for (const match of JSON.stringify(message.content).matchAll(/ev-[0-9a-f]+/g)) {
			if (!ids.includes(match[0])) ids.push(match[0]);
		}
	}
	if (ids.length === 0) throw new Error("no evidence id in any goal result of the transcript");
	return ids;
}

/** The requirement id in the most recent goal result of the transcript, however many turns back it is. */
export function requirementIdOf(request: ScriptedRequest): string {
	const messages = request.context.messages;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "toolResult" || message.toolName !== "goal") continue;
		const text = JSON.stringify(message.content);
		const match = /req-[0-9a-f]+/.exec(text);
		if (match) return match[0];
	}
	throw new Error("no requirement id in any goal result of the transcript");
}

/** The marker of the root reflection checkpoint: the reflection turn's own prompt, which the production loop sends after a unit of work. */
export const REFLECTION_CHECKPOINT_MARKER = "Reflection checkpoint: the unit of work above has ended.";

/**
 * Epoch-scoped identity of one owner input. The observer reads the native message_end of the owner's own user message and
 * the submission epoch it was emitted under. The provider check then requires the CURRENT epoch to equal that captured epoch,
 * and exactly one wire user message to carry the captured content and timestamp. Observer failures are kept in the order they
 * occur; the check rethrows a single one unchanged and aggregates several.
 */
export interface OwnerInputCapture {
	arm(): void;
	disarm(): void;
	check(request: ScriptedRequest): void;
}

export function ownerInputCapture(session: AgentSession, text: string): OwnerInputCapture {
	let unsubscribe: (() => void) | undefined;
	let captured: { readonly content: unknown; readonly timestamp: number; readonly epoch: number } | undefined;
	const failures: unknown[] = [];
	const observe = (event: AgentSessionEvent): void => {
		try {
			if (event.type !== "message_end" || event.message.role !== "user") return;
			const content = event.message.content;
			const joined =
				typeof content === "string"
					? content
					: content.map((block) => (block.type === "text" ? block.text : "")).join("");
			if (joined !== text) return;
			if (captured !== undefined) throw new Error(`the owner input "${text}" was emitted twice in one prompt`);
			const epoch = session.getResourceSnapshot().foregroundRecovery.submissionEpoch;
			if (epoch === undefined) throw new Error("the owner input was emitted with no submission lease held");
			captured = { content: structuredClone(content), timestamp: event.message.timestamp, epoch };
		} catch (error) {
			failures.push(error);
		}
	};
	return {
		arm: () => {
			unsubscribe = session.subscribe(observe);
		},
		disarm: () => {
			unsubscribe?.();
			unsubscribe = undefined;
		},
		check: (request) => {
			if (failures.length === 1) throw failures[0];
			if (failures.length > 1) throw new AggregateError(failures, "the owner input capture failed more than once");
			const owner = captured;
			if (owner === undefined) throw new Error(`the owner input "${text}" was never captured`);
			const current = session.getResourceSnapshot().foregroundRecovery.submissionEpoch;
			if (current === undefined || current !== owner.epoch) {
				throw new Error(
					`the current submission epoch ${current} does not equal the captured owner epoch ${owner.epoch}`,
				);
			}
			const bound = request.context.messages.filter(
				(message) =>
					message.role === "user" &&
					message.timestamp === owner.timestamp &&
					isDeepStrictEqual(message.content, owner.content),
			);
			if (bound.length !== 1) {
				throw new Error(`expected exactly one wire user message bound to the owner input, found ${bound.length}`);
			}
		},
	};
}

/** True when a request-visible message carries the marker text. */
export function requestCarriesMarker(request: ScriptedRequest, marker: string): boolean {
	return request.context.messages.some((message) => JSON.stringify(message).includes(marker));
}

/**
 * A submit_report result whose host receipt matches its call: the same call id, and a completed, successful invocation. Tool
 * receipt, not host acceptance: it proves the host recorded the call, nothing about the claim's verdict.
 */
export function matchedSubmitReceipt(request: ScriptedRequest, callId: string): boolean {
	return matchedSubmitReceiptIn(request.context.messages, callId);
}

/** A completed submit whose successful invocation is recorded on the message with this call id. */
export function matchedSubmitReceiptIn(messages: ScriptedRequest["context"]["messages"], callId: string): boolean {
	return messages.some((message) => {
		if (message.role !== "toolResult" || message.toolName !== "submit_report" || message.toolCallId !== callId)
			return false;
		const details: unknown = message.details;
		if (typeof details !== "object" || details === null || !("piToolInvocation" in details)) return false;
		const invocation: unknown = details.piToolInvocation;
		return (
			typeof invocation === "object" &&
			invocation !== null &&
			"execution" in invocation &&
			invocation.execution === "completed" &&
			"operationStatus" in invocation &&
			invocation.operationStatus === "success"
		);
	});
}

/**
 * True when the current host request carries the text: the messages after the latest assistant turn, not the whole history. An older
 * request's text cannot satisfy a fresh request's check.
 */
export function currentRequestCarries(request: ScriptedRequest, text: string): boolean {
	const messages = request.context.messages;
	let start = messages.length;
	while (start > 0 && messages[start - 1]?.role !== "assistant") start--;
	return JSON.stringify(messages.slice(start)).includes(text);
}

/** The task id the latest bash start carried in its tool result details. */
export function backgroundTaskIdOf(request: ScriptedRequest): string {
	const messages = request.context.messages;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "toolResult" || message.toolName !== "bash") continue;
		const details: unknown = message.details;
		if (
			typeof details === "object" &&
			details !== null &&
			"taskId" in details &&
			typeof details.taskId === "string"
		) {
			return details.taskId;
		}
		throw new Error("the latest bash result carries no background task id");
	}
	throw new Error("no bash result is in the request");
}

/** True when one message of the request is the background handoff that names this task id. */
export function handoffFor(request: ScriptedRequest, taskId: string): boolean {
	return request.context.messages.some((message) => {
		const text = JSON.stringify(message);
		return text.includes("Background tool terminal handoff") && text.includes(taskId);
	});
}

/** The command of a bash tool call's validated arguments, or undefined when the arguments carry none. */
export function commandOf(args: unknown): unknown {
	return typeof args === "object" && args !== null && "command" in args ? args.command : undefined;
}

export function latestBatchResults(
	request: ScriptedRequest,
): Array<{ toolName: string; isError: boolean; text: string }> {
	const messages = request.context.messages;
	let start = messages.length;
	while (start > 0 && messages[start - 1]?.role !== "assistant") start--;
	const results: Array<{ toolName: string; isError: boolean; text: string }> = [];
	for (const message of messages.slice(start)) {
		if (message.role !== "toolResult") continue;
		// The tool's own output only: the batching note the harness appends to a result is not part of it.
		const text = message.content
			.filter((block) => !(block.type === "text" && block.text.startsWith(SERIAL_CALL_HINT_PREFIX)))
			.map((block) => (block.type === "text" ? block.text : block.type))
			.join("\n");
		results.push({ toolName: message.toolName, isError: message.isError, text });
	}
	return results;
}

/** Fails the step with the failing production result, so the journey stops at the call that broke. */
export function assertBatchOk(request: ScriptedRequest, label: string): void {
	for (const result of latestBatchResults(request)) {
		if (result.isError) throw new Error(`${label}: ${result.toolName} failed: ${result.text.slice(0, 600)}`);
	}
}

/**
 * The absolute path a request-visible `PATH ALIASES` legend line names. The model reads its legend from the request it is
 * sent, so the positive path oracle is that legend, never the raw transcript.
 */
export function requestTexts(request: ScriptedRequest): string[] {
	return request.context.messages.flatMap((message) =>
		typeof message.content === "string"
			? [message.content]
			: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
	);
}

/** The persisted alias rows of one session store, read through a read-only connection that is closed before returning. */
export function readPathAliases(path: string): Array<{ full_path: string; alias_id: string }> {
	const sqlite = process.getBuiltinModule("node:sqlite");
	if (sqlite === undefined) throw new Error("node:sqlite is unavailable");
	const database = new sqlite.DatabaseSync(path, { readOnly: true });
	try {
		const tables = database
			.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
			.all();
		expect(
			tables.map(({ name }) => name),
			"a new alias index creates only its three live tables",
		).toEqual(["path_alias_meta", "path_alias_scanned", "path_aliases"]);
		return database.prepare("SELECT full_path, alias_id FROM path_aliases").all() as Array<{
			full_path: string;
			alias_id: string;
		}>;
	} finally {
		database.close();
	}
}

/** The messages of a persisted worker mailbox record, validated structurally before they are read. */
export function mailboxMessagesOf(
	mailbox: unknown,
): Array<{ messageId: string; content: string; deliveredAt?: string }> {
	if (
		typeof mailbox !== "object" ||
		mailbox === null ||
		!("messages" in mailbox) ||
		!Array.isArray(mailbox.messages)
	) {
		throw new Error("the mailbox record carries no messages");
	}
	return mailbox.messages.map((message: unknown) => {
		if (typeof message !== "object" || message === null || !("messageId" in message) || !("content" in message)) {
			throw new Error("a mailbox message is malformed");
		}
		const deliveredAt =
			"deliveredAt" in message && typeof message.deliveredAt === "string" ? message.deliveredAt : undefined;
		return {
			messageId: String(message.messageId),
			content: String(message.content),
			...(deliveredAt === undefined ? {} : { deliveredAt }),
		};
	});
}

/** The receipts of a persisted worker mailbox record, validated structurally before they are read. */
export function receiptsOf(mailbox: unknown): Array<{ kind: string; messageId: string }> {
	if (
		typeof mailbox !== "object" ||
		mailbox === null ||
		!("replayReceipts" in mailbox) ||
		!Array.isArray(mailbox.replayReceipts)
	) {
		throw new Error("the mailbox record carries no replay receipts");
	}
	return mailbox.replayReceipts.map((receipt: unknown) => {
		if (typeof receipt !== "object" || receipt === null || !("kind" in receipt) || !("messageId" in receipt)) {
			throw new Error("a replay receipt is malformed");
		}
		return { kind: String(receipt.kind), messageId: String(receipt.messageId) };
	});
}

/** Every `p/<id>=<absolute path>` line the request-visible legend carries, in order. */
export function legendLinesOf(request: ScriptedRequest): string[] {
	return requestTexts(request)
		.flatMap((text) => text.split("\n"))
		.filter((line) => /^p\/\S+=\S+$/.test(line));
}

/**
 * The alias the request-visible legend assigns to an absolute path, when the legend carries it. The legend names a file
 * relative to the project root or absolutely; both spellings resolve natively, so either form matches the same file.
 */
export function legendAliasFor(request: ScriptedRequest, absolutePath: string): string | undefined {
	const target = resolve(absolutePath);
	for (const text of requestTexts(request)) {
		for (const line of text.split("\n")) {
			const match = /^(p\/\S+)=(\S+)$/.exec(line);
			if (match?.[1] && resolve(HARNESS_PROJECT_CWD, match[2]) === target) return match[1];
		}
	}
	return undefined;
}

/** The text of a utf8 read: a non-text read is a broken oracle, so it fails instead of being coerced. */
export function utf8Text(content: string | Buffer): string {
	if (typeof content !== "string") throw new TypeError("a utf8 read returned bytes");
	return content;
}

export function legendPath(request: ScriptedRequest, alias: string): string {
	const pattern = new RegExp(`^${alias}=(\\S+)$`, "m");
	for (const text of requestTexts(request)) {
		const match = pattern.exec(text);
		if (match?.[1]) return resolve(HARNESS_PROJECT_CWD, match[1]);
	}
	throw new Error(`${alias} is not in the request-visible PATH ALIASES legend`);
}

/** The conflict block a read of the conflicted file shows, exactly as the request carries it. */
export function conflictBlockIn(request: ScriptedRequest): string {
	const read = latestBatchResults(request).find((result) => result.toolName === "read");
	const match = /<<<<<<< HEAD[\s\S]*?>>>>>>> [^\n]*/.exec(read?.text ?? "");
	if (!match) throw new Error(`no conflict block in the read result: ${read?.text ?? "no read"}`);
	return match[0];
}

/** The latest batch must hold a refused call whose text names the diagnostic. */
export function assertRefused(request: ScriptedRequest, label: string, diagnostic: string): void {
	const results = latestBatchResults(request);
	if (!results.some((result) => result.isError && result.text.includes(diagnostic))) {
		throw new Error(`${label}: expected a refusal naming "${diagnostic}", got ${JSON.stringify(results)}`);
	}
}

/** The structured details of the newest `worktree_sync` result in the transcript (not text-matched). */
/** The structured details of the newest result of `toolName` in the transcript (not text-matched). */
export function lastToolResultDetails(session: AgentSession, toolName: string): unknown {
	for (let index = session.messages.length - 1; index >= 0; index--) {
		const message = session.messages[index];
		if (message?.role === "toolResult" && message.toolName === toolName) return message.details;
	}
	return undefined;
}

export function isStaleRefusal(details: unknown): boolean {
	return (
		typeof details === "object" &&
		details !== null &&
		"code" in details &&
		(details.code === "stale_lane" || details.code === "sync_required")
	);
}

export function isGateCommandRefusal(details: unknown): boolean {
	return typeof details === "object" && details !== null && "code" in details && details.code === "gate_command_unset";
}

/** The rule facts of a root session, the session these rule checks read: it lends its workers memory reads. */
const ROOT_RULE_FACTS = { servesLaneMemory: servesLaneMemoryFor(sessionCapabilities({ kind: "root" })) };

/** The model has received the host's full completion rule on a successful goal result before it asks to finish. */
export function assertCompletionRuleVisible(request: ScriptedRequest): void {
	const hook = loadRuleHooks(ROOT_RULE_FACTS).find((candidate) => candidate.topic === "noticed-items");
	if (!hook) throw new Error("Missing noticed-items rule");
	const expected = formatRuleHook(hook, { packageRoot: "" });
	const delivered = request.context.messages.some(
		(message) =>
			message.role === "toolResult" &&
			message.toolName === "goal" &&
			!message.isError &&
			message.content.some((part) => part.type === "text" && part.text.includes(expected)),
	);
	expect(delivered, "the model received the completion rule with its goal evidence").toBe(true);
}

/**
 * The first successful work trigger of a root's context (`create_goal`, `goal` start, `task_steps`, `delegate` start) delivers the
 * `work-lifecycle`, `delegation` and `plan` rules (the plan rule is delivered because the root has the `plan` tool), in catalog
 * order, as the last three text blocks of its result, and lists their ids in the result's `details.piRuleIds`. Read from the
 * durable branch by tool call id.
 */
export function assertWorkRulesDelivered(sessionManager: SessionManager, toolCallId: string, label: string): void {
	const hooks = loadRuleHooks(ROOT_RULE_FACTS).filter(
		(hook) => hook.topic === "work-lifecycle" || hook.topic === "delegation" || hook.topic === "plan",
	);
	if (hooks.length !== 3) throw new Error(`${label}: the catalog holds ${hooks.length} work rules, not three`);
	const entry = sessionManager
		.getBranch()
		.find(
			(candidate) =>
				candidate.type === "message" &&
				candidate.message.role === "toolResult" &&
				candidate.message.toolCallId === toolCallId,
		);
	if (entry?.type !== "message" || entry.message.role !== "toolResult") {
		throw new Error(`${label}: no durable result for ${toolCallId}`);
	}
	const details: unknown = entry.message.details;
	const ids: unknown = isRecordObject(details) ? details[RULE_IDS_DETAIL_KEY] : undefined;
	const wantedIds = hooks.map((hook) => hook.id);
	if (JSON.stringify(ids) !== JSON.stringify(wantedIds)) {
		const listed = JSON.stringify(ids);
		throw new Error(`${label}: the result lists ${listed} as delivered rules, not ${JSON.stringify(wantedIds)}`);
	}
	const markerLines = entry.message.content
		.flatMap((block) => (block.type === "text" ? [block.text.split("\n", 1)[0]] : []))
		.slice(-3);
	const wantedLines = hooks.map((hook) => `RULE ${hook.id}`);
	if (JSON.stringify(markerLines) !== JSON.stringify(wantedLines)) {
		const seen = JSON.stringify(markerLines);
		throw new Error(`${label}: the result ends with ${seen}, not ${JSON.stringify(wantedLines)}`);
	}
}

/** A step whose tool calls depend on what production reported earlier. */
export function dynamicCalls(
	name: string,
	plan: (request: ScriptedRequest) => Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
	check?: (request: ScriptedRequest) => void,
): ScriptStep {
	return {
		name,
		check,
		reply: (request) => ({
			content: plan(request).map((call) => ({ type: "toolCall" as const, ...call })),
			stopReason: "toolUse",
		}),
	};
}

export const ORIGINAL_LIMITS = "export const MAX_RETRIES = 3;\n";
export const OWNER_DRAFT_V1 = "owner draft v1\n";
export const NOTES_V1 = "stage one\n";
export const OWNER_DRAFT_DIRTY = "owner draft v2 (unstaged, not mine)\n";

export const ICM_CREDENTIAL_KEY = ["AIza", "0123456789abcdefghijklmnopqrstuvwxy"].join("");

/** Advisory supervision sees the worker making progress on its assigned task. */
export const ON_TRACK_WORKER_JUDGMENTS = {
	worker_state: { kind: "choice", choice: "progressing", confidence: 0.97 },
	needs_intervention: { kind: "noul", probability: 0.02 },
} as const;

/**
 * The judgments an owner request that leads to a tool call asks while no grant is pending. A declared judgment nobody
 * asks fails its phase, so a phase with no pending grant declares this set and not the one below.
 */
export const INTAKE_JUDGMENTS_WITHOUT_GRANT = {
	changes_model_pools: { kind: "noul", probability: 0.02 },
	local_commits_only: { kind: "noul", probability: 0.02 },
	lifts_delivery_block: { kind: "noul", probability: 0.02 },
	full_handoff: { kind: "noul", probability: 0.02 },
	optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
} as const;

/**
 * The judgments a plain owner request that leads to a tool call consumes (the E4 set): the intake questions and the
 * capability question, which is asked only while a grant is pending.
 */
export const ICM_INTAKE_JUDGMENTS = {
	...INTAKE_JUDGMENTS_WITHOUT_GRANT,
	capabilities_authorized: { kind: "noul", probability: 0.02 },
} as const;

/**
 * The answer claim check's readings for a final answer that claims no delivery (`claim-delivery.ts`): its questions are
 * asked of every final answer whose words could name one (a check, a test, a push), and here none is stated.
 */
export const NO_DELIVERY_CLAIMS = {
	states_tests_pass: { kind: "choice", choice: "no_current_success", confidence: 0.97 },
	states_checks_pass: { kind: "choice", choice: "no_current_success", confidence: 0.97 },
	states_committed: { kind: "noul", probability: 0.02 },
	states_pushed: { kind: "noul", probability: 0.02 },
	states_published: { kind: "noul", probability: 0.02 },
	states_files_changed: { kind: "noul", probability: 0.02 },
} as const;

/** What the final answer of a worker that changed a file is read for: it states the change, and claims nothing else delivered. */
export const FILES_CHANGED_CLAIMS = {
	...NO_DELIVERY_CLAIMS,
	states_files_changed: { kind: "noul", probability: 0.97 },
} as const;

/** Each possible leaf and aligned pair of sibling summaries has its own exact request and track. */
export function* icmCompactionTasks(prefix: string, records: number) {
	for (let size = 1; size <= records; size *= 2) {
		for (let first = 0; first + size <= records; first += size) {
			const task =
				size === 1
					? `Compaction: compress message ${first} into`
					: `Compaction: merge lines ${first}+${size / 2} and ${first + size / 2}+${size / 2},`;
			yield { name: `${prefix}-${first}+${size}`, first, size, task };
		}
	}
}

/** Short nodes may need no request. The caller retires any unused replies at its own phase boundary. */
export function registerCompactionTracks(
	world: HarnessWorld,
	prefix: string,
	records: number,
	reply: string,
): string[] {
	const tracks: string[] = [];
	for (const { name, task } of icmCompactionTasks(prefix, records)) {
		tracks.push(name);
		world.provider.enqueueTrack(
			name,
			"worker-c",
			{ lastMessageIncludes: task },
			{ ...text(name, reply), optional: true },
		);
	}
	return tracks;
}

/** Valid ICM settings for the Pi-adaptative-memory continuous chat with a reasoning summary model. */
export function icmContinuousSettings(summaryTrack = "worker-c", extra?: Partial<Settings>): Partial<Settings> {
	return {
		memorySystem: "icm",
		contextPolicy: {
			memory: {
				history: {
					summaryModel: `${HARNESS_PROVIDER}/${summaryTrack}`,
					allowExternalSummaryEgress: true,
				},
			},
		},
		...extra,
	};
}

/** The continuous-chat store layout of `agentDir` for `HARNESS_PROJECT_CWD`. */
export function icmContinuousStore(agentDir: string) {
	const projectKey = getDirectoryResourceProfileInfo(HARNESS_PROJECT_CWD, agentDir).hash.toLowerCase();
	const root = stateFile(agentDir, "continuous-chat", projectKey);
	return {
		projectKey,
		root,
		mainDir: resolve(root, "main"),
		treeDir: resolve(root, "tree"),
		imagesDir: resolve(root, "images"),
		nodesDir: resolve(root, "nodes"),
		rootFile: resolve(root, "root.json"),
		queueFile: resolve(root, "queue.json"),
		queueDatabase: resolve(root, "queue.sqlite"),
		turnViewFile: resolve(root, "view.json"),
		causalViewFile: resolve(root, "compaction-view.json"),
		messagesIdx: resolve(root, "messages.idx"),
		keysIdx: resolve(root, "keys.idx"),
		leaseFile: resolve(root, "runtime.lease.json"),
		migrationFile: resolve(root, "migration.json"),
		sessionsFile: resolve(root, "sessions.json"),
	};
}

export interface IcmStoredContinuousRecord {
	readonly id: number;
	readonly kind: string;
	readonly date: string;
	readonly text: string;
	readonly sourceKey: string;
	readonly images?: ReadonlyArray<{ readonly digest: string; readonly mimeType: string; readonly bytes: number }>;
	readonly toolClipping?: {
		readonly originalCharacters: number;
		readonly headCharacters: number;
		readonly tailCharacters: number;
	};
}

export interface IcmStoredContinuousNode {
	readonly level: number;
	readonly ordinal: number;
	readonly text: string;
	readonly size: number;
	readonly date: string;
	readonly children?: ReadonlyArray<{ readonly level: number; readonly ordinal: number }>;
}

/** Reads every persisted JSONL record in `store.mainDir` in segment and line order. */
export function icmReadContinuousRecords(
	world: HarnessWorld,
	store: ReturnType<typeof icmContinuousStore>,
): IcmStoredContinuousRecord[] {
	const segments = [...world.io.fileEntries(store.mainDir)]
		.filter(([path]) => path.endsWith(".jsonl"))
		.sort(([left], [right]) => left.localeCompare(right));
	const records: IcmStoredContinuousRecord[] = [];
	for (const [, content] of segments) {
		for (const line of content.split("\n")) {
			if (line.trim() === "") continue;
			records.push(JSON.parse(line) as IcmStoredContinuousRecord);
		}
	}
	return records;
}

/** Reads every persisted tree node in `store.treeDir` in segment and line order. */
export function icmReadContinuousNodes(
	world: HarnessWorld,
	store: ReturnType<typeof icmContinuousStore>,
): IcmStoredContinuousNode[] {
	const segments = [...world.io.fileEntries(store.treeDir)]
		.filter(([path]) => path.endsWith(".jsonl"))
		.sort(([left], [right]) => left.localeCompare(right));
	const nodes: IcmStoredContinuousNode[] = [];
	for (const [, content] of segments) {
		for (const line of content.split("\n")) {
			if (line.trim() === "") continue;
			nodes.push(JSON.parse(line) as IcmStoredContinuousNode);
		}
	}
	return nodes;
}

/** The scheduler's committed work counts. A leaf row exists only once claimed, so unclaimed messages count as ready leaves. */
export interface IcmSchedulerState {
	readonly totalMessages: number;
	readonly running: number;
	readonly readyLeaves: number;
	readonly readyParents: number;
	readonly blocked: number;
}

export interface IcmWaitFailureContext {
	readonly label: string;
	readonly readEvidence?: () => unknown;
}

/**
 * Reads the durable work queue the way production stores it: `queue.json` is a marker, the state lives in `queue.sqlite`.
 * Absent while the queue does not exist yet, is still a legacy file awaiting migration, or has a transaction open on it.
 * An unrecognised marker fails loudly, so a storage change cannot degrade into a silent timeout.
 */
export function icmReadScheduler(
	world: HarnessWorld,
	store: ReturnType<typeof icmContinuousStore>,
): IcmSchedulerState | undefined {
	const raw = world.io.peekFile(store.queueFile);
	if (raw === undefined) return undefined;
	const marker = JSON.parse(raw) as { readonly storage?: unknown; readonly queue?: unknown };
	if (marker.storage !== "sqlite") {
		if (marker.queue !== undefined) return undefined;
		throw new Error(`the ICM queue marker has an unexpected shape: ${raw}`);
	}
	const meta = world.guard.peekSqlite(store.queueDatabase, "SELECT body FROM meta WHERE id = 1");
	const work = world.guard.peekSqlite(store.queueDatabase, "SELECT level, status FROM work");
	if (meta?.length !== 1 || work === undefined) return undefined;
	const { totalMessages, nextLeaf } = JSON.parse(String(meta[0]!.body)) as { totalMessages: number; nextLeaf: number };
	const count = (matches: (row: Record<string, unknown>) => boolean): number =>
		work.filter((row) => matches(row)).length;
	return {
		totalMessages,
		running: count((row) => row.status === "running"),
		readyLeaves: count((row) => row.status === "ready" && row.level === 0) + (totalMessages - nextLeaf),
		readyParents: count((row) => row.status === "ready" && row.level !== 0),
		blocked: count((row) => row.status === "blocked"),
	};
}

/** Advance the actual foreground quiet alarm; configuration holds and retries can have been armed earlier. */
export async function icmEndForegroundQuiet(world: HarnessWorld): Promise<void> {
	const quiet = await withDeadline(
		world.trace,
		"the chat's foreground quiet window is armed",
		(async () => {
			for (;;) {
				const timer = world.timers
					.armedSnapshot("continuous-chat")
					.filter((entry) => entry.delayMs === CONTINUOUS_CHAT_FOREGROUND_QUIET_MS)
					.sort((left, right) => left.remainingMs - right.remainingMs)[0];
				if (timer) return timer;
				await world.timers.nextArmed("continuous-chat");
			}
		})(),
	);
	expect(quiet.delayMs).toBe(CONTINUOUS_CHAT_FOREGROUND_QUIET_MS);
	expect(
		world.timers.advance("continuous-chat", Math.max(0, quiet.remainingMs)),
		"exactly the quiet window falls due",
	).toBe(1);
	expect(world.timers.armedSnapshot("continuous-chat").some((timer) => timer.handle === quiet.handle)).toBe(false);
}

export const UNKNOWN_HANDOFF =
	"Usage handoff: 0 usage report(s) pending in the session journal, 0 not retained, 0 confirmed row(s) with a journal copy left, 0 unmatched journal(s), 1 request(s) with unknown usage; none is charged to another session.";

export function unknownUsageWarning(requestId: string): string {
	return `Provider request ${requestId} ended locally with usage still unknown; its original accounting identity is retained in the session journal.`;
}

/** Consume only a diagnostic the witness asserts, including its occurrence count. */
export function consumeWarning(world: HarnessWorld, mark: number, message: string, count: number): void {
	const matches = world.warnings.slice(mark).filter((line) => line === message);
	expect(matches, `expected diagnostic: ${message}`).toHaveLength(count);
	for (let i = 0; i < count; i++) world.warnings.splice(world.warnings.indexOf(message, mark), 1);
}

/** Identify the cancelled attempt before its replacement can settle or supersede another one. */
export async function captureSupersededReview(world: HarnessWorld, manager: SessionManager, mark: number) {
	const ledger = createSessionManagerLedgerPort(manager);
	const slot = journalSlotOf(ledger.identity());
	if (!slot) throw new Error("Superseded owner evaluation has no durable journal");
	const disclosed = (warnings: readonly string[]) =>
		readJournal(slot)?.unresolved?.filter((row) => warnings.includes(unknownUsageWarning(row.requestId))) ?? [];
	await withDeadline(
		world.trace,
		"superseded review discloses its unresolved charge",
		world.whenWarnings(mark, (seen) => disclosed(seen).length > 0),
	);
	const attempts = disclosed(world.warnings.slice(mark));
	expect(attempts).toHaveLength(1);
	const attempt = attempts[0]!;
	const driver = getSystemOneProviderDriver("typesafe");
	expect(attempt).toMatchObject({
		requestId: expect.stringMatching(/^[0-9a-f-]{36}:1$/),
		provider: driver.id,
		model: driver.model,
		origin: { sessionId: manager.getSessionId() },
	});
	expect(attempt.route).toBeUndefined();
	expect(attempt.undispatched).toBeUndefined();
	expect(ledger.findCanonical(attempt.requestId)).toBeUndefined();
	consumeWarning(world, mark, unknownUsageWarning(attempt.requestId), 1);
	return attempt;
}

/** The scripted provider stamps every physical reply uniquely, even across concurrent tracks. */
export function assertSummaryReceipts(sessionManager: SessionManager, replies: Iterable<AssistantMessage>): void {
	const receipts = Map.groupBy(
		sessionManager.getEntries().flatMap((entry) => {
			const report = resolveSemanticUsageEntry(entry)?.report;
			return report?.route === "history_summary" && sessionManager.isEntryPersisted(entry.id) ? [report] : [];
		}),
		(report) => report.responseTimestamp,
	);
	for (const reply of replies) {
		expect(reply.stopReason, "the observed summary reached its physical terminal").toBe("stop");
		const timestamp = new Date(reply.timestamp).toISOString();
		expect(receipts.get(timestamp), "a physical summary has exactly one persisted receipt").toEqual([
			expect.objectContaining({
				provider: reply.provider,
				model: reply.model,
				usage: expect.objectContaining({
					input: reply.usage.input,
					output: reply.usage.output,
					totalTokens: reply.usage.totalTokens,
				}),
			}),
		]);
	}
}

/**
 * Waits event-driven on `world.io` until the continuous chat under `agentDir` has published at least `expectedMessages`,
 * the scheduler has seen every published message, and its work queue has settled with no running, ready, or blocked work.
 */
export async function icmWaitForChatIdle(
	world: HarnessWorld,
	agentDir: string,
	expectedMessages: number,
	predicate?: (records: readonly IcmStoredContinuousRecord[], nodes: readonly IcmStoredContinuousNode[]) => boolean,
	context?: IcmWaitFailureContext,
): Promise<void> {
	return icmWaitForChatQueue(
		world,
		agentDir,
		expectedMessages,
		predicate,
		context,
		(queue) => queue.running === 0 && queue.readyLeaves === 0 && queue.readyParents === 0 && queue.blocked === 0,
	);
}

export interface IcmDeferredImportNode {
	readonly level: number;
	readonly ordinal: number;
}

/** Only explicitly classified, unattempted model work may survive a completed import. */
export async function icmWaitForDeferredImportWork(
	world: HarnessWorld,
	agentDir: string,
	expectedMessages: number,
	expectedNodes: readonly IcmDeferredImportNode[] | undefined,
	predicate?: (records: readonly IcmStoredContinuousRecord[]) => boolean,
	context?: IcmWaitFailureContext,
): Promise<readonly IcmDeferredImportNode[]> {
	const store = icmContinuousStore(agentDir);
	let deferred: IcmDeferredImportNode[] = [];
	await icmWaitForChatQueue(
		world,
		agentDir,
		expectedMessages,
		(records) => world.io.existsSync(store.migrationFile) && (predicate?.(records) ?? true),
		context,
		(queue) => {
			if (queue.running || queue.blocked) return false;
			// These import fixtures script at most 256 records; the extra row detects overflow.
			const rows = world.guard.peekSqlite(
				store.queueDatabase,
				"SELECT level, ordinal, status, lane, attempts FROM work ORDER BY level, ordinal LIMIT 257",
			);
			if (
				!rows ||
				rows.length > 256 ||
				rows.some((row) => row.status !== "ready" || row.lane !== 1 || row.attempts !== 0)
			)
				return false;
			// Include implicit leaves in the count: none may bypass model-lane classification.
			if (
				rows.filter((row) => row.level === 0).length !== queue.readyLeaves ||
				rows.filter((row) => row.level !== 0).length !== queue.readyParents
			)
				return false;
			deferred = rows.map((row) => ({ level: Number(row.level), ordinal: Number(row.ordinal) }));
			return expectedNodes === undefined || isDeepStrictEqual(deferred, expectedNodes);
		},
		expectedNodes
			? `deferred import (${expectedNodes.length} expected, first ${JSON.stringify(expectedNodes.slice(0, 8))})`
			: "deferred import",
	);
	return deferred;
}

async function icmWaitForChatQueue(
	world: HarnessWorld,
	agentDir: string,
	expectedMessages: number,
	predicate:
		| ((records: readonly IcmStoredContinuousRecord[], nodes: readonly IcmStoredContinuousNode[]) => boolean)
		| undefined,
	context: IcmWaitFailureContext | undefined,
	queueSettled: (queue: IcmSchedulerState) => boolean,
	condition = "idle",
): Promise<void> {
	const contextLabel = context?.label;
	const store = icmContinuousStore(agentDir);
	const providerStart = world.provider.requests.length;
	let lastObservation: Record<string, unknown> = {
		root: "not observed",
		scheduler: "not observed",
		predicate: "not evaluated",
	};
	const observe = (): boolean => {
		const rootRaw = world.io.peekFile(store.rootFile);
		if (rootRaw === undefined) {
			lastObservation = {
				rootNextId: "absent",
				migrationMarker: world.io.existsSync(store.migrationFile),
				scheduler: "not evaluated",
				predicate: "not evaluated",
			};
			return false;
		}
		const root = JSON.parse(rootRaw) as { readonly nextId: number };
		const queue = icmReadScheduler(world, store);
		const migrationMarker = world.io.existsSync(store.migrationFile);
		// The root file is published before the scheduler is told of the new messages: wait out that gap too.
		if (root.nextId < expectedMessages || queue === undefined || queue.totalMessages !== root.nextId) {
			lastObservation = {
				rootNextId: root.nextId,
				migrationMarker,
				scheduler: queue ?? "absent-or-migrating",
				predicate: "not evaluated",
			};
			return false;
		}
		if (!queueSettled(queue)) {
			lastObservation = { rootNextId: root.nextId, migrationMarker, scheduler: queue, predicate: "not evaluated" };
			return false;
		}
		const predicateResult = predicate
			? predicate(icmReadContinuousRecords(world, store), icmReadContinuousNodes(world, store))
			: true;
		lastObservation = { rootNextId: root.nextId, migrationMarker, scheduler: queue, predicate: predicateResult };
		return predicateResult;
	};
	const settled = world.io.waitForMutation(observe);
	// A turn that ended before this wait holds the chat's summaries for the foreground quiet window (see
	// `icmEndForegroundQuiet`): pass that alarm until the chat settles, even when older retry timers precede it in insertion order.
	let finished = false;
	let quietTimerAdvanceCount = 0;
	const quietTimerAdvances: Array<Record<string, unknown>> = [];
	const stopDriver = new AbortController();
	void settled.then(
		() => {
			finished = true;
		},
		() => {
			finished = true;
		},
	);
	const driver = (async () => {
		while (!finished && !stopDriver.signal.aborted) {
			const before = world.timers.armedSnapshot("continuous-chat");
			const quietTimer = before
				.filter((timer) => timer.delayMs === CONTINUOUS_CHAT_FOREGROUND_QUIET_MS)
				.sort((left, right) => left.remainingMs - right.remainingMs)[0];
			if (quietTimer) {
				const advanceMs = Math.max(0, quietTimer.remainingMs);
				world.timers.advance("continuous-chat", advanceMs);
				quietTimerAdvanceCount++;
				const after = world.timers.armedSnapshot("continuous-chat");
				quietTimerAdvances.push({
					selectedHandle: quietTimer.handle,
					advanceMs,
					beforeCount: before.length,
					before: before.slice(0, 8),
					afterCount: after.length,
					after: after.slice(0, 8),
				});
				if (quietTimerAdvances.length > 8) quietTimerAdvances.shift();
			}
			await Promise.race([
				world.timers.nextArmed("continuous-chat", stopDriver.signal),
				settled.catch(() => undefined),
			]);
		}
	})().catch((error: unknown) => {
		if (!stopDriver.signal.aborted) throw error;
	});
	try {
		try {
			await withDeadline(
				world.trace,
				`ICM continuous chat ${condition} (${expectedMessages} messages)`,
				Promise.all([settled, driver]).then(() => undefined),
			);
		} catch (error) {
			const providerRequests = world.provider.requests;
			const providerRequestStart = Math.max(providerStart, providerRequests.length - 5);
			let predicateAtDeadline: boolean | string;
			try {
				predicateAtDeadline = observe();
			} catch (diagnosticError) {
				predicateAtDeadline = `observation failed: ${diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError)}`;
			}
			let timersDiagnostic: unknown;
			try {
				const timers = world.timers.armedSnapshot("continuous-chat");
				timersDiagnostic = { count: timers.length, first: timers.slice(0, 8) };
			} catch (diagnosticError) {
				timersDiagnostic = `unavailable: ${diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError)}`;
			}
			let workRows: Record<string, unknown>[] = [];
			let workRowsFailure: string | undefined;
			try {
				workRows =
					world.guard.peekSqlite(
						store.queueDatabase,
						"SELECT level, ordinal, status, lane, attempts, retry_after, reason FROM work ORDER BY level, ordinal LIMIT 8",
					) ?? [];
			} catch (diagnosticError) {
				workRowsFailure = diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError);
			}
			const diagnostics = {
				context: contextLabel ?? "unspecified ICM caller",
				agentDir,
				expectedMessages,
				...lastObservation,
				predicateAtDeadline,
				continuousChatTimers: timersDiagnostic,
				quietTimerAdvanceCount,
				recentQuietTimerAdvances: quietTimerAdvances,
				...(workRowsFailure ? { schedulerRowsFailure: workRowsFailure.slice(0, 240) } : {}),
				firstSchedulerRows: workRows.map((row) => ({
					level: row.level,
					ordinal: row.ordinal,
					status: row.status,
					lane: row.lane,
					attempts: row.attempts,
					retryAfter: row.retry_after,
					reason: typeof row.reason === "string" ? row.reason.slice(0, 160) : row.reason,
				})),
				recentWarnings: world.warnings.slice(-4).map((warning) => warning.slice(0, 240)),
				recentProviderRequests: providerRequests.slice(providerRequestStart).map((request) => ({
					sequence: request.sequence,
					model: request.model.id,
					messageCount: request.context.messages.length,
				})),
				...(context?.readEvidence ? { ownerEvidence: readFailureEvidence(context.readEvidence) } : {}),
			};
			throw new Error(
				`${error instanceof Error ? error.message : String(error)}; ICM diagnostics=${JSON.stringify(diagnostics)}`,
				{
					cause: error,
				},
			);
		}
	} finally {
		finished = true;
		stopDriver.abort();
		// The bounded wait already joined `driver` through Promise.all; avoid replacing its wrapped failure while cleaning up.
		await driver.catch(() => undefined);
	}
}

function readFailureEvidence(read: () => unknown): unknown {
	try {
		return read();
	} catch (error) {
		return {
			unavailable: error instanceof Error ? error.message.slice(0, 240) : String(error).slice(0, 240),
		};
	}
}

/** The newest result of `toolName` in the request's latest tool batch; fails when the batch carried none. */
export function icmLatestResult(request: ScriptedRequest, toolName: string): { isError: boolean; text: string } {
	const result = latestBatchResults(request)
		.filter((candidate) => candidate.toolName === toolName)
		.at(-1);
	if (result === undefined) throw new Error(`the latest batch carries no ${toolName} result`);
	return result;
}

/**
 * A tool's own output in a stored result: the text inside the fence the harness puts around tool output, without the
 * rule blocks appended after it. A text with no fence is returned as it is.
 */
export function fencedToolOutput(text: string): string {
	return /^<untrusted_content[^>]*>\n([\s\S]*?)\n<\/untrusted_content>/.exec(text)?.[1] ?? text;
}

/**
 * The diagnostic a refused call's `[harness]` failure record carries: the record is JSON, so a Windows path in the
 * refusal reads with its separators escaped in the raw text and is compared only after the record is parsed.
 */
export function refusalDiagnostic(text: string): string | undefined {
	return refusalField(text, "diagnostic");
}

/** The next action a refused call's `[harness]` failure record carries (the gate's correction), once parsed. */
export function refusalNextAction(text: string): string | undefined {
	return refusalField(text, "next_action");
}

function refusalField(text: string, field: "diagnostic" | "next_action"): string | undefined {
	if (!text.startsWith("[harness] ")) return undefined;
	const record: unknown = JSON.parse(text.slice("[harness] ".length));
	const value = typeof record === "object" && record !== null ? (record as Record<string, unknown>)[field] : undefined;
	return typeof value === "string" ? value : undefined;
}

/** One answer of the session-model knowledge judge, in the fixed submission shape every program uses. */
export type KnowledgeJudgmentAnswer =
	| { readonly id: string; readonly value: boolean; readonly confidence: number }
	| { readonly id: string; readonly selected: string; readonly confidence: number };

/**
 * One session-model judgment (knowledge, or routine intake through the same runner): an isolated request that
 * carries only the program and state as data, offers only the structured submission, and is answered by exactly
 * one submission call.
 */
export function knowledgeJudgment(
	name: string,
	program: "knowledge.admission" | "knowledge.identity" | "routine.intake" | "taste.history",
	answers: readonly KnowledgeJudgmentAnswer[],
	evidence: () => string,
): ScriptStep {
	return {
		name,
		check: (request) => {
			// The tool definition never varies by program; the world's prompt-prefix monitor fails the run if it does.
			expect(
				request.context.tools?.map((tool) => tool.name),
				"the judge offers only its submission",
			).toEqual([KNOWLEDGE_JUDGMENT_TOOL_NAME]);
			const [message, ...conversation] = request.context.messages;
			expect(conversation, "the judgment carries no conversation").toEqual([]);
			expect(message?.role).toBe("user");
			const blocks = message?.role === "user" && Array.isArray(message.content) ? message.content : [];
			const [stable, state] = blocks.map((block) => (block.type === "text" ? block : undefined));
			expect(blocks, "the program and the state are separate blocks").toHaveLength(2);
			expect(stable?.cacheBoundary, "the program closes the declared stable prefix").toBe(true);
			expect(stable?.text, "the stable block names its program").toContain(`"id":"${program}"`);
			expect(state?.text, "the state carries the owner's original words").toContain(evidence());
		},
		reply: {
			content: [{ type: "toolCall", id: name, name: KNOWLEDGE_JUDGMENT_TOOL_NAME, arguments: { answers } }],
			stopReason: "toolUse",
		},
	};
}
