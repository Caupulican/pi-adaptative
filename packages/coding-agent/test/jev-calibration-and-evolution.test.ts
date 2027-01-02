import "./setup-tool-catalog.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME } from "../src/config.ts";
import { CacheCustody } from "../src/core/context/cache-custody.ts";
import { computeSkillDigest } from "../src/core/context/skill-repair.ts";
import { EvolutionGate } from "../src/core/learning/evolution-gate.ts";
import { appendLearningAuditSnapshot } from "../src/core/learning/learning-audit.ts";
import {
	LearningRollbackController,
	type LearningRollbackResult,
	prepareRollback,
} from "../src/core/learning/learning-rollback-controller.ts";
import { executeFileLearningRollback } from "../src/core/learning/learning-rollback-executor.ts";
import { LiveReloadCustody } from "../src/core/live-reload-custody.ts";
import {
	initializeVerificationCalibrationSchema,
	VerificationCalibrationStore,
} from "../src/core/operator-projection/verification-calibration-store.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { openSqliteDatabase } from "../src/core/storage/sqlite-database.ts";
import {
	duplicateQuestionId,
	newCodeUnits,
	planCodeDuplicateBatches,
	SemanticUnitIndex,
	scanSemanticDuplicates,
} from "../src/core/system-one/code-duplicates.ts";
import { arenaUnitFeatures, ScoringScratch, scoreProbe } from "../src/core/system-one/code-unit-arena.ts";
import { readOperationEffects, readOperationRequest } from "../src/core/system-one/operation-classifier.ts";
import { MAX_PROJECTION_BYTES, StateProjector } from "../src/core/system-one/projector.ts";
import { verificationEvaluationReasons } from "../src/core/system-one/semantic-evaluation-ledger.ts";
import { SYSTEM_ONE_TOOL_NAME } from "../src/core/system-one/tool-names.ts";
import type { ExecutionState } from "../src/core/system-one/types.ts";
import {
	createVerificationCalibrationLoop,
	refreshVerificationCalibration,
	verificationObservationSplit,
} from "../src/core/system-one/verification-calibration-loop.ts";
import {
	isBoundedLocalShellRecovery,
	VerificationCoordinator,
} from "../src/core/system-one/verification-coordinator.ts";
import {
	captureVerificationArguments,
	MIN_RESOLUTION_CONFIDENCE,
	SemanticVerificationObligationTracker,
	type SemanticVerificationSnapshot,
} from "../src/core/system-one/verification-obligations.ts";
import { VERIFICATION_OPERATION_FEATURES } from "../src/core/system-one/verification-operation-policy.ts";
import type { SemanticDecisionEngine } from "../src/kernel/decision/engine.ts";
import { isDecisivelyFalse, isDecisivelyTrue, readNoul, settledAnswer } from "../src/kernel/decision/noul.ts";

import { SessionManager } from "../src/kernel/node.ts";

it("grounds contradicted allows and independent host holds without treating model holds as truth", () => {
	using database = openSqliteDatabase({ databasePath: ":memory:" });
	initializeVerificationCalibrationSchema(database);
	const store = new VerificationCalibrationStore(database);
	const observation = {
		sessionId: "fixture-session",
		candidateId: "fixture-candidate",
		tool: "bash",
		local: { scopeEligible: true, boundedRead: true },
		probabilities: [0.98, 0.03, 0.02, 0.04],
		baselineAdmitted: true,
	};
	const allowed = store.recordObservation({ ...observation, decision: "allow" });
	const receipt = randomUUID();
	store.attachReceipt(allowed, receipt);
	expect(
		store.labelObservationsByReceipts(observation.sessionId, [receipt], "host_verified_resolution_rejected"),
	).toBe(1);
	const modelHold = store.recordObservation({ ...observation, decision: "adverse_side_question" });
	expect(store.labelObservationById(modelHold, "host_verified_hold")).toBe(true);
	expect(store.labelObservationById(modelHold, "host_deterministic_hold")).toBe(false);
	store.recordDeterministicHold(observation);
	const grounded = store.listGroundedObservations();
	expect(grounded).toHaveLength(2);
	expect(grounded.every(({ expectedAllow }) => !expectedAllow)).toBe(true);
	expect(grounded).toContainEqual(expect.objectContaining({ decision: "deterministic_hold", probabilities: [] }));
});

it("respects promotion cooldown and requires new ground truth before another fit", () => {
	using database = openSqliteDatabase({ databasePath: ":memory:" });
	initializeVerificationCalibrationSchema(database);
	const store = new VerificationCalibrationStore(database);
	const now = Date.now();
	store.promoteCalibration(
		{
			id: "d".repeat(64),
			weights: { version: 1, features: VERIFICATION_OPERATION_FEATURES, intercept: 0, coefficients: [0, 0, 0, 0] },
			trainingRows: 16,
			heldoutRows: 8,
			accuracy: 0.8,
			falseAllowRate: 0,
			falseRejectRate: 0,
			deadlockRate: null,
			createdAt: now,
		},
		undefined,
	);
	const list = vi.spyOn(store, "listGroundedObservations");
	list.mockReturnValue(
		Array.from({ length: 200 }, (_, i) => ({
			id: `item-${i}`,
			local: { scopeEligible: true, boundedRead: true },
			probabilities: [0.9, 0.02, 0.04, 0.02],
			decision: "allow",
			baselineAdmitted: true,
			expectedAllow: i % 2 === 0,
			labeledAt: now - 10,
		})),
	);
	expect(new Set(store.listGroundedObservations().map((row) => verificationObservationSplit(row.id))).size).toBe(2);
	expect(refreshVerificationCalibration(store, true, now + 1).status).toBe("calibration_cooldown");
	expect(refreshVerificationCalibration(store, true, now + 3_600_001).status).toBe("insufficient_new_samples");
});

it("recognizes PowerShell observations and refuses script effects as bounded recovery", async () => {
	expect(isBoundedLocalShellRecovery("powershell", { command: "Get-Content README.md" })).toBe(true);
	for (const [tool, command] of [
		["bash", "./task.sh"],
		["bash", "node task.mjs"],
		["bash", "python task.py"],
		["bash", "bash task.sh"],
		["bash", "node -e '1+1'"],
		["powershell", "pwsh -File job.ps1"],
	])
		expect(isBoundedLocalShellRecovery(tool, { command }, true)).toBe(false);
	const judge = vi.fn(async () => ({ id: "judgment", answers: {} }));
	using database = openSqliteDatabase({ databasePath: ":memory:" });
	initializeVerificationCalibrationSchema(database);
	const store = new VerificationCalibrationStore(database);
	const candidate = { id: "candidate", scope: process.cwd(), kind: "repository" } as const;
	let snapshot: SemanticVerificationSnapshot | undefined;
	const verification = new VerificationCoordinator(
		{
			getReceiverId: () => "fixture-receiver",
			getCandidate: () => candidate,
			getCandidateScope: () => candidate.scope,
			captureCandidate: async () => candidate,
			captureFence: () => () => true,
			storage: {
				getBranchKey: () => "fixture",
				readRecords: () => snapshot,
				appendRecord: (_key, value) => {
					snapshot = value;
				},
			},
		},
		judge,
		{ calibrationPort: createVerificationCalibrationLoop(() => store) },
	);
	verification.require("peer_review", ["Check a changed invariant"]);
	const invoke = vi.fn(async () => ({ content: [], details: {} }));
	for (const action of ["status", "evidence", "uncertainties", "resolve_uncertainty"]) {
		await verification.executeOperation({ tool: SYSTEM_ONE_TOOL_NAME, args: { action }, cwd: process.cwd() }, invoke);
	}
	await verification.executeOperation(
		{
			tool: "powershell",
			args: { command: "Get-Content README.md" },
			cwd: process.cwd(),
		},
		invoke,
	);
	await expect(
		verification.executeOperation({ tool: "bash", args: { command: "git push" }, cwd: process.cwd() }, invoke),
	).rejects.toThrow();
	expect(invoke).toHaveBeenCalledTimes(5);
	expect(judge).not.toHaveBeenCalled();
	expect(store.listGroundedObservations()).toMatchObject([
		{ decision: "deterministic_hold", expectedAllow: false, probabilities: [] },
	]);
	expect(refreshVerificationCalibration(store, false)).toMatchObject({
		status: "insufficient_grounded_data",
		rows: 0,
	});
});

it("compacts multibyte projections while retaining constraints and active scope", () => {
	const secret = "fixture-sensitive-value";
	const state: ExecutionState = {
		run_id: "fixture",
		schema_version: "1.0",
		phase: "executing",
		objective: {
			request: "review",
			normalized_goal: "review",
			non_goals: [],
			constraints: [{ id: "must-keep", text: secret, severity: "hard", source: "user", verified: false }],
			acceptance_criteria: [],
		},
		repo: {
			root: ".",
			baseline_revision: "start",
			current_revision: "end",
			dirty_at_start: false,
			allowed_paths: ["src/"],
			protected_paths: [],
		},
		plan: {
			version: 1,
			steps: [
				{
					id: "step1",
					goal: "read",
					status: "active",
					action_class: "inspect",
					dependencies: [],
					proof_obligations: ["source-proof"],
				},
			],
		},
		observations: Array.from({ length: 32 }, (_, index) => ({
			id: `obs-${index}`,
			text: `${secret} ${"界".repeat(12_000)}`,
			source: { trust: "authoritative", kind: "file", locator: "src/example.ts", content_hash: "hash" },
			freshness: "fresh",
			status: "observed",
		})),
		claims: [],
		hypotheses: [],
		tool_events: [],
		changes: [],
		verification: [],
		decisions: [],
		risks: [],
		completion: { requested: false, attempt: 0, gates: [] },
	};
	const projector = new StateProjector([secret]);
	for (const projection of [
		projector.preflight(state, "step1"),
		projector.postflight(state, "step1"),
		projector.completion(state),
	]) {
		const text = JSON.stringify(projection);
		expect(Buffer.byteLength(text)).toBeLessThan(MAX_PROJECTION_BYTES);
		expect(text).toContain("must-keep");
		expect(text).toContain("source-proof");
		expect(text).not.toContain(secret);
	}
});

it("skips escaping duplicate candidates and plans complete byte-bounded pairs", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-wave-e-"));
	try {
		const root = join(directory, "repo");
		mkdirSync(root);
		const source = "function fixture(x) {\nconst y = x * 3;\nreturn y + 4;\n}";
		writeFileSync(join(directory, "outside.js"), source);
		writeFileSync(join(root, "inside.js"), source);
		symlinkSync(join(directory, "outside.js"), join(root, "escape.js"));
		const index = new SemanticUnitIndex(root, "**/*.js", async () => ["../outside.js", "inside.js", "escape.js"]);
		await index.refresh();
		expect(index.allUnits().map(({ path }) => path)).toEqual(["inside.js"]);
		expect(newCodeUnits("write", { path: "../outside.js", content: source }, root)).toEqual([]);
		const pairs = Array.from({ length: 12 }, (_, i) => ({
			unit: { path: `src/a${i}.ts`, name: "first", line: 1, code: "a".repeat(3900) },
			candidates: [{ path: `src/b${i}.ts`, name: "second", line: 1, code: "b".repeat(3900) }],
		}));
		const batches = planCodeDuplicateBatches(pairs, "fixture-model", (value) => value);
		expect(batches.length).toBeGreaterThan(1);
		expect(batches.flatMap(({ indexes }) => indexes)).toHaveLength(pairs.length);
		expect(batches[0]!.questions[duplicateQuestionId(0, 0)]).toMatchObject({
			instructions: expect.stringContaining("decision or workflow"),
			criteria: {
				true: expect.stringContaining("effect order, failure and cancellation"),
				false: expect.stringContaining("adapter delegates"),
			},
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("keeps recorded direction and provisional decisions distinct from decisive evidence", () => {
	const stored = { band: "hard_fail", direction: "required_false", noul: 0 };
	expect(isDecisivelyTrue(stored)).toBe(true);
	expect(isDecisivelyFalse(stored)).toBe(false);
	expect(isDecisivelyTrue({ band: "unknown", noul: 1 })).toBe(false);
	expect(settledAnswer({ band: "soft_pass" })).toBe(true);
	expect(isDecisivelyTrue({ band: "soft_pass" })).toBe(false);
	expect(settledAnswer({ noul: 0.19 })).toBe(false);
	expect(isDecisivelyFalse({ noul: 0.19 })).toBe(false);
	expect(isDecisivelyFalse({ noul: 0.07 })).toBe(true);
});

it("requires an explicit finite model probability for operation requests and effects", () => {
	const mechanical = { value: true };
	expect(readNoul(mechanical, "required_true")).toBe("hard_pass");
	for (const answer of [
		true,
		1,
		mechanical,
		{ probabilityTrue: 1 },
		{ noul: -1, value: true },
		{ noul: NaN },
		{ noul: Infinity },
		{ noul: 1.01 },
	]) {
		expect(readOperationRequest({ request_authorizes: answer })).toBeUndefined();
		expect(readOperationEffects({ leaves_machine: answer }).leaves_machine).toBeUndefined();
	}
	expect(readOperationRequest({ request_authorizes: { noul: 1 } })).toBe(1);
	expect(readOperationEffects({ leaves_machine: { noul: 0 } }).leaves_machine).toBe(0);
});

it("judges each cross-layer pair once and surfaces incomplete judgments", async () => {
	const index = new SemanticUnitIndex(".", "**/*.ts", async () => []);
	const unit = { path: "core/save.ts", name: "save", line: 1, code: "function save() { persist(); publish(); }" };
	const candidate = {
		path: "ui/save.ts",
		name: "submit",
		line: 1,
		code: "function submit() { persist(); publish(); }",
	};
	const additionalPairs = [
		{ unit, candidate },
		{ unit: { ...candidate }, candidate: { ...unit } },
		{ unit, candidate: unit },
		{ unit, candidate: { ...candidate, line: 7 } },
		{ unit, candidate: { ...candidate, name: "other" } },
	];
	const scan = await scanSemanticDuplicates({
		index,
		additionalPairs,
		controller: {
			evaluateCodeDuplicates: async () => ({
				[duplicateQuestionId(0, 0)]: { noul: 1 },
				[duplicateQuestionId(1, 0)]: { noul: 1.5 },
			}),
		},
	});
	expect(scan).toMatchObject({ units: 4, pairs: 3, requests: 1, failedRequests: 1 });
	expect(scan.verdicts.map(({ band }) => band)).toEqual(["hard_pass", "missing", "missing"]);
	const limited = await scanSemanticDuplicates({
		index,
		additionalPairs: [
			{ unit, candidate: { ...candidate, code: "x".repeat(30_000) } },
			{ unit, candidate: { ...candidate, line: 7 } },
		],
		controller: { evaluateCodeDuplicates: async () => ({ [duplicateQuestionId(0, 0)]: { noul: 0.99 } }) },
	});
	expect(limited.verdicts.map((item) => item.band)).toEqual(["hard_pass", "oversized"]);
	const failed = await scanSemanticDuplicates({
		index,
		additionalPairs: [{ unit, candidate }],
		controller: {
			evaluateCodeDuplicates: async () => {
				throw new Error("unavailable");
			},
		},
	});
	expect(failed).toMatchObject({ failedRequests: 1, verdicts: [{ unit, candidate, band: "missing" }] });
});

it("steers uncertain evolution and requires exact rollback before admission", async () => {
	let band = "hard_pass";
	const evaluate = vi.fn(async (program: Parameters<SemanticDecisionEngine["evaluate"]>[0], _state: unknown) => ({
		results: Object.fromEntries(
			program.decisions.map(({ id }) => [
				id,
				{
					kind: "boolean",
					direction: "required_true",
					band: id === "contained" ? band : "hard_pass",
				},
			]),
		),
	}));
	const gate = new EvolutionGate(() => ({ evaluate }) as unknown as SemanticDecisionEngine);
	const expectedDigest = "f".repeat(64);
	const target = "fixture/SKILL.md";
	const proposal = {
		kind: "skill_update",
		summary: "Improve recurring procedure",
		evidence: "synthetic evidence",
		expectedDigest,
		target,
	} as const;
	expect(await gate.decide(proposal)).toMatchObject({
		disposition: "refine",
		reasons: ["matching_rollback_required"],
	});
	const complete = {
		...proposal,
		rollback: { kind: "skill_restore", target, expectedDigest, previous: "old", instructions: "Restore old text." },
	} as const;
	const credential = "opaque fixture credential";
	expect(
		await gate.decide({ ...complete, summary: credential, evidence: credential }, undefined, [credential]),
	).toMatchObject({ disposition: "admit" });
	expect(evaluate.mock.lastCall?.[1]).toMatchObject({ summary: "[REDACTED_SECRET]", evidence: "[REDACTED_SECRET]" });
	band = "hard_fail";
	expect(await gate.decide(complete)).toMatchObject({ disposition: "reject", reasons: ["contained:failed"] });
	expect(await gate.decide({ ...complete, evidence: "x".repeat(20_000) })).toMatchObject({
		disposition: "refine",
		reasons: ["evidence_exceeds_budget"],
	});
});

it("checks digest, scope, and currentness for each filesystem inverse", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-wave-e-rollback-"));
	const files = [
		["skill_restore", join(CONFIG_DIR_NAME, "skills", "demo", "SKILL.md"), "old skill"],
		["script_or_automation_remove", join(CONFIG_DIR_NAME, "scripts", "demo.sh"), undefined],
		["extension_unload_restore", join(CONFIG_DIR_NAME, "extensions", "demo.ts"), "old extension"],
	] as const;
	const extensionChange = vi.fn(
		async (_path: string, verify: () => boolean, restore: () => boolean, _reload: boolean, begin: () => void) => {
			if (!verify()) throw new Error("Extension target changed");
			begin();
			if (!restore()) throw new Error("Extension target changed during unload");
		},
	);
	try {
		for (const [kind, target, previous] of files) {
			const path = join(cwd, target);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, "new");
			const plan = prepareRollback({
				kind,
				target,
				previous,
				expectedDigest: computeSkillDigest("new"),
				instructions: "Undo exact change.",
			});
			if (!plan || !("expectedDigest" in plan) || !("instructions" in plan))
				throw new Error("Expected a prepared file inverse");
			expect(
				await executeFileLearningRollback(plan, { cwd, agentDir: cwd, current: () => false, extensionChange }),
			).toMatchObject({ ok: false, unchanged: true });
			expect(readFileSync(path, "utf8")).toBe("new");
			expect(await executeFileLearningRollback(plan, { cwd, agentDir: cwd, extensionChange })).toMatchObject({
				ok: true,
			});
			if (previous !== undefined) expect(readFileSync(path, "utf8")).toBe(previous);
			else expect(() => readFileSync(path)).toThrow();
		}
		expect(extensionChange).toHaveBeenCalledOnce();
		expect(
			prepareRollback({
				kind: "skill_restore",
				target: "../outside",
				previous: "old",
				expectedDigest: "f".repeat(64),
				instructions: "Restore",
			}),
		).toBeUndefined();
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

it("holds live reload until the foreground is cold and drops a changed session generation", async () => {
	const cache = new CacheCustody();
	let busy = true;
	let generation = 1;
	const live = new LiveReloadCustody(
		cache,
		() => busy,
		() => generation,
		vi.fn(),
	);
	const apply = vi.fn();
	await live.request("skills", apply);
	cache.flushColdMoment("compaction");
	expect(apply).not.toHaveBeenCalled();
	expect(cache.classify({ lane: "foreground", prefixIntact: false }).classification).toBe("unsanctioned");
	busy = false;
	cache.flushColdMoment("turn boundary");
	expect(apply).toHaveBeenCalledOnce();
	expect(cache.classify({ lane: "foreground", prefixIntact: false })).toMatchObject({
		classification: "sanctioned",
		kind: "live-reload:skills",
	});
	busy = true;
	await live.request("skills", apply);
	generation++;
	busy = false;
	cache.flushColdMoment("changed branch");
	expect(apply).toHaveBeenCalledOnce();
	expect(cache.classify({ lane: "foreground", prefixIntact: false }).classification).toBe("unsanctioned");
	await live.request("settings-prompt", () => false);
	expect(cache.classify({ lane: "foreground", prefixIntact: false }).classification).toBe("unsanctioned");
	await live.request("settings-prompt", () => true);
	expect(cache.classify({ lane: "foreground", prefixIntact: false })).toMatchObject({
		classification: "sanctioned",
		kind: "live-reload:settings-prompt",
	});
});

it("records only host-named verification questions, declared choices and usable probabilities", () => {
	const choice = { type: "choice" as const, instructions: "Check the proof.", criteria: { refutes: "Direct check" } };
	expect(
		verificationEvaluationReasons(
			{
				verified: { type: "boolean", instructions: "Resolved?" },
				reproduction: choice,
				recheck: choice,
				missing: { type: "boolean", instructions: "Present?" },
			},
			{
				verified: { noul: 0.929 },
				reproduction: { choice: "refutes", confidence: 0.99, probabilities: { refutes: 0.7 } },
				recheck: { choice: "unexpected response text" },
				missing: { noul: Number.NaN },
				unasked: { choice: "extra data" },
			},
		),
	).toEqual([
		"verified P=0.929",
		"reproduction choice=refutes P=0.7",
		"recheck missing or invalid choice",
		"missing P=none",
	]);
});

it("scopes previously judged proof to its candidate and reads legacy tokens", () => {
	expect(MIN_RESOLUTION_CONFIDENCE).toBe(0.85);
	let snapshot: SemanticVerificationSnapshot | undefined;
	const tracker = new SemanticVerificationObligationTracker({
		getBranchKey: () => "fixture-branch",
		readRecords: () => snapshot,
		appendRecord: (_key, next) => {
			snapshot = next;
		},
	});
	const receiverId = "fixture-receiver";
	const { id } = tracker.open({
		source: "test",
		reason: "Check source.",
		receiverId,
		candidateKind: "repository",
		candidateId: "first",
		scope: ".",
	});
	const proof = (candidateId: string) => ({
		id,
		receiverId,
		candidateId,
		disposition: "rejected" as const,
		evidence: [
			{
				role: "reproduction" as const,
				receiptId: tracker.recordReceipt({
					callId: candidateId,
					receiverId,
					candidateBefore: candidateId,
					candidateAfter: candidateId,
					succeeded: true,
					tool: "repo_read",
					args: captureVerificationArguments({}),
					output: "bounded host evidence",
				}),
			},
		],
	});
	const first = proof("first");
	const prepared = tracker.prepareResolution(first);
	if (!prepared.ready) throw new Error(prepared.reason);
	expect(
		tracker.resolve({
			...first,
			judgment: { token: prepared.token, id: "first-judgment", accepted: true, confidence: 0.849 },
		}),
	).toMatchObject({
		resolved: false,
		reason: "judgment_confidence_below_threshold",
	});
	expect(snapshot?.judgedTokens).toMatchObject([{ obligationId: id, candidateId: "first" }]);
	if (!snapshot) throw new Error("Expected retained snapshot");
	snapshot = {
		...snapshot,
		judgedTokens: snapshot.judgedTokens.map(({ obligationId, fingerprint }) => ({ obligationId, fingerprint })),
	};
	expect(tracker.prepareResolution(first)).toMatchObject({ ready: false });
	const next = proof("next");
	const nextPrepared = tracker.prepareResolution(next);
	if (!nextPrepared.ready) throw new Error(nextPrepared.reason);
	expect(nextPrepared.priorRejections).toBe(0);
	expect(
		tracker.resolve({
			...next,
			judgment: {
				token: nextPrepared.token,
				id: "next-judgment",
				accepted: true,
				confidence: MIN_RESOLUTION_CONFIDENCE,
			},
		}),
	).toMatchObject({ resolved: true });
});

it("serializes runtime reloads and rechecks foreground occupancy after async readiness", async () => {
	const cache = new CacheCustody();
	let busy = false;
	const ready = Promise.withResolvers<void>();
	const releaseFirst = Promise.withResolvers<void>();
	const firstStarted = Promise.withResolvers<void>();
	const live = new LiveReloadCustody(
		cache,
		() => busy,
		() => 1,
		vi.fn(),
		undefined,
		() => ready.promise,
	);
	const applyFirst = vi.fn(async () => {
		firstStarted.resolve();
		await releaseFirst.promise;
	});
	const applySecond = vi.fn(async () => {});
	const first = live.requestRuntime("one", applyFirst);
	const second = live.requestRuntime("two", applySecond);
	ready.resolve();
	await firstStarted.promise;
	expect(applySecond).not.toHaveBeenCalled();
	busy = true;
	releaseFirst.resolve();
	await Promise.all([first, second]);
	expect(applySecond).not.toHaveBeenCalled();
	busy = false;
	cache.flushColdMoment("settled");
	await live.requestRuntime("barrier", async () => {});
	expect(applySecond).toHaveBeenCalledOnce();
});

it("refuses an exact reload at entry and after preparation without publishing a sanction", async () => {
	const cache = new CacheCustody();
	let busy: boolean | string = "context compaction or branch summarization is active";
	const prepare = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const apply = vi.fn(async () => {});
	const live = new LiveReloadCustody(
		cache,
		() => busy,
		() => 1,
		vi.fn(),
		undefined,
		async () => {
			entered.resolve();
			await prepare.promise;
		},
	);
	await expect(live.requestExactRuntime("resources", apply)).rejects.toThrow(/branch summarization is active/);
	busy = false;
	const exact = live.requestExactRuntime("resources", apply);
	await entered.promise;
	busy = true;
	prepare.resolve();
	await expect(exact).rejects.toThrow(/streaming or a tool call is active/);
	expect(cache.deferredCount).toBe(0);
	expect(apply).not.toHaveBeenCalled();
	busy = false;
	await expect(
		live.requestExactRuntime("resources", async () => {
			throw new Error("reload failed");
		}),
	).rejects.toThrow("reload failed");
	expect(cache.classify({ lane: "foreground", prefixIntact: false }).classification).toBe("unsanctioned");
	await live.requestExactRuntime("resources", apply);
	expect(cache.classify({ lane: "foreground", prefixIntact: false })).toMatchObject({
		classification: "sanctioned",
		kind: "live-reload:resources",
	});
	expect(apply).toHaveBeenCalledOnce();
});

it("keeps vault reconciliation, inventory refresh, and settings refresh separate while busy", () => {
	const cache = new CacheCustody();
	let busy = true;
	const live = new LiveReloadCustody(
		cache,
		() => busy,
		() => 1,
		vi.fn(),
	);
	const refresh = vi.fn();
	const reconcile = vi.fn();
	const prompt = vi.fn();
	expect(live.deferWhileBusy("skills-vault", reconcile)).toBe(true);
	expect(live.deferWhileBusy("skills", refresh)).toBe(true);
	expect(live.deferWhileBusy("settings-prompt", prompt)).toBe(true);
	expect(cache.deferredCount).toBe(3);
	expect(refresh).not.toHaveBeenCalled();
	busy = false;
	cache.flushColdMoment("settled");
	for (const apply of [refresh, reconcile, prompt]) expect(apply).toHaveBeenCalledOnce();
});

it.each([false, true])("preserves rollback retry safety when unchanged publication fails = %s", async (fault) => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
	const auditId = "fixture-inverse";
	appendLearningAuditSnapshot(manager, {
		id: auditId,
		proposalId: "proposal",
		layer: "extension",
		action: "apply",
		summary: "Install fixture",
		reasonCode: "fixture",
		createdAt: new Date().toISOString(),
		decision: {
			kind: "apply",
			confidence: 100,
			requiresApproval: false,
			reasonCode: "fixture",
			summary: "Install fixture",
		},
		rollback: {
			kind: "extension_unload_restore",
			target: "fixture.ts",
			expectedDigest: "f".repeat(64),
			instructions: "Undo fixture.",
		},
	});
	const apply = vi.fn(async (): Promise<LearningRollbackResult> => ({ ok: true, reason: "rollback_applied" }));
	apply.mockResolvedValueOnce({ ok: false, reason: "extension_rollback_unavailable", unchanged: true } as const);
	const original = manager.appendCustomEntry.bind(manager);
	vi.spyOn(manager, "appendCustomEntry").mockImplementation((type, data) => {
		if (fault && type === "learning_rollback" && (data as { phase?: string })?.phase === "unchanged") {
			throw new Error("fixture could not write acknowledgement");
		}
		return original(type, data);
	});
	const deps = { getSessionManager: () => manager, isDisposed: () => false, execute: apply };
	const before = new LearningRollbackController(deps);
	const first = await before.rollback(auditId);
	expect(first).toMatchObject({
		ok: false,
		reason: fault ? "rollback_journal_unavailable" : "extension_rollback_unavailable",
	});
	const resumed = new LearningRollbackController(deps);
	expect(await resumed.rollback(auditId)).toMatchObject(
		fault ? { ok: false, reason: "rollback_outcome_unknown" } : { ok: true, reason: "rollback_applied" },
	);
	expect(apply).toHaveBeenCalledTimes(fault ? 1 : 2);
});

it("accepts canonical targets through configured aliases and refuses symlink escapes", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-wave-e-scope-"));
	try {
		const actual = join(directory, "actual");
		const alias = join(directory, "alias");
		const actualSkill = join(actual, CONFIG_DIR_NAME, "skills", "fixture", "SKILL.md");
		mkdirSync(dirname(actualSkill), { recursive: true });
		symlinkSync(actual, alias, process.platform === "win32" ? "junction" : "dir");
		writeFileSync(actualSkill, "new skill");
		const base = {
			kind: "skill_restore",
			previous: "previous",
			expectedDigest: computeSkillDigest("new skill"),
			instructions: "Restore.",
		} as const;
		const scope = { cwd: alias, agentDir: alias };
		expect(await executeFileLearningRollback({ ...base, target: realpathSync(actualSkill) }, scope)).toMatchObject({
			ok: true,
		});
		expect(readFileSync(actualSkill, "utf8")).toBe("previous");
		const outside = join(directory, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "SKILL.md"), "new skill");
		const redirect = join(dirname(dirname(actualSkill)), "redirect");
		symlinkSync(outside, redirect, process.platform === "win32" ? "junction" : "dir");
		expect(await executeFileLearningRollback({ ...base, target: join(redirect, "SKILL.md") }, scope)).toMatchObject({
			ok: false,
			unchanged: true,
		});
		expect(readFileSync(join(outside, "SKILL.md"), "utf8")).toBe("new skill");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("distinguishes a busy extension refusal from failure after unload starts", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-wave-e-extension-"));
	try {
		const target = join(cwd, CONFIG_DIR_NAME, "extensions", "fixture.ts");
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, "new extension");
		const plan = {
			kind: "extension_unload_restore",
			target,
			previous: "old extension",
			expectedDigest: computeSkillDigest("new extension"),
			instructions: "Restore.",
		} as const;
		const busy = await executeFileLearningRollback(plan, {
			cwd,
			agentDir: cwd,
			extensionChange: async () => {
				throw new Error("busy");
			},
		});
		expect(busy).toMatchObject({ ok: false, unchanged: true });
		const partial = await executeFileLearningRollback(plan, {
			cwd,
			agentDir: cwd,
			extensionChange: async (_file, _verify, _restore, _reload, begin) => {
				begin();
				throw new Error("failure after unload began");
			},
		});
		expect(partial).toEqual({ ok: false, reason: "rollback_apply_failed" });
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

it("broadens read-only verification checks while rejecting mutating flags", () => {
	for (const command of [
		"tsc --noEmit -p tsconfig.json",
		"tsc --noEmit --pretty --noErrorTruncation --skipLibCheck",
		"biome check src/a.ts",
		"biome lint --diagnostic-level=error src",
		"biome ci src",
		"cargo check --workspace",
		"cargo clippy --all-targets",
		"git diff --check",
	]) {
		expect(isBoundedLocalShellRecovery("bash", { command }, true), command).toBe(true);
	}
	for (const command of [
		"tsc --noEmit --watch",
		"tsc --init",
		"tsc --build",
		"tsc --noEmit --generateTrace trace",
		"tsc --noEmit --tsBuildInfoFile build.tsbuildinfo",
		"biome check --write src",
		"biome check --unsafe src",
		"biome lint --apply src",
		"cargo clippy --fix",
	]) {
		expect(isBoundedLocalShellRecovery("bash", { command }, true), command).toBe(false);
	}
});

it("updates live duplicate postings incrementally without calling the lister and builds the arena lazily", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-live-dup-"));
	try {
		const a =
			"export function computeOrderTotal(items, tax) {\n  const sub = sumItems(items);\n  const fee = applyTax(sub, tax);\n  return finalizeAmount(sub, fee);\n}\n";
		const b =
			"export function calculateCartTotal(items, tax) {\n  const sub = sumItems(items);\n  const fee = applyTax(sub, tax);\n  return finalizeAmount(sub, fee);\n}\n";
		const unrelated =
			"export function readName(path) {\n  const text = loadFile(path);\n  return parseName(text);\n}\n";
		writeFileSync(join(dir, "a.ts"), a);
		writeFileSync(join(dir, "b.ts"), b);
		const lister = vi.fn(async () => ["a.ts"]);
		const index = new SemanticUnitIndex(dir, "**/*.ts", lister);
		await index.refresh();
		expect(lister).toHaveBeenCalledTimes(1);
		await index.updateFiles(["b.ts"]);
		expect(lister).toHaveBeenCalledTimes(1);
		const expectDuplicateOfA = () => {
			const unitB = index.allUnits().find((u) => u.path === "b.ts")!;
			expect(index.candidates(unitB)).toMatchObject([{ unit: { path: "a.ts", name: "computeOrderTotal" } }]);
		};
		// Every unit makes the same calls here, so each call is shared by the whole corpus.
		expectDuplicateOfA();
		expect(index.snapshot().units).toHaveLength(2);
		writeFileSync(join(dir, "c.ts"), unrelated);
		await index.updateFiles(["c.ts"]);
		expect(lister).toHaveBeenCalledTimes(1);
		expectDuplicateOfA();
		expect(index.snapshot().units).toHaveLength(3);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("compares identical call sets that every unit shares, but not one generic shared call", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-universal-calls-"));
	const source = (name: string, calls: string[]) =>
		`export function ${name}(input) {\n${calls.map((call) => `  ${call}(input);\n`).join("")}  return input;\n}\n`;
	const indexOf = async (corpus: string, unitCalls: Record<string, string[]>) => {
		const root = join(dir, corpus);
		mkdirSync(root);
		const index = new SemanticUnitIndex(root, "**/*.ts", async () => []);
		// One file at a time: a batch is indexed in the order its reads finish.
		for (const [name, calls] of Object.entries(unitCalls)) {
			writeFileSync(join(root, `${name}.ts`), source(name, calls));
			await index.updateFiles([`${name}.ts`]);
		}
		return index;
	};
	// Candidates of one unit, which the live postings and the scan arena must score alike.
	const candidates = async (corpus: string, probeName: string, unitCalls: Record<string, string[]>) => {
		const index = await indexOf(corpus, unitCalls);
		const { arena, units } = index.snapshot();
		const probe = units.findIndex((unit) => unit.name === probeName);
		const scanned = scoreProbe(
			arena,
			arenaUnitFeatures(arena, probe),
			probe,
			{ minSimilarity: 0.35, structuralMinTokens: 50, limit: 5 },
			new ScoringScratch(arena.unitCount),
		).map(({ unit, callSimilarity }) => [units[unit]!.name, callSimilarity]);
		const live = index.candidates(units[probe]!).map(({ unit, callSimilarity }) => [unit.name, callSimilarity]);
		expect(live).toEqual(scanned);
		return live;
	};
	const save = ["persistValue", "publishValue"];
	try {
		expect(await candidates("generic", "second", { first: ["logValue"], second: ["logValue"] })).toEqual([]);
		expect(await candidates("identical", "second", { first: save, second: save })).toEqual([["first", 1]]);
		// A unit with a further call of its own does not make an identical set.
		const mixed = { first: save, second: save, audit: [...save, "auditValue"] };
		expect(await candidates("mixed", "second", mixed)).toEqual([["first", 1]]);
		expect(await candidates("extra", "audit", mixed)).toEqual([]);
		// An unindexed probe making only some of the universal calls also has a zero norm, and is no duplicate.
		const full = [...save, "auditValue"];
		const index = await indexOf("unindexed", { first: full, second: full });
		const external = (calls: string[]) => ({ path: "new.ts", name: "draft", line: 1, code: source("draft", calls) });
		expect(index.candidates(external(save))).toEqual([]);
		expect(index.candidates(external(full)).map(({ unit }) => unit.name)).toEqual(["first", "second"]);
		const { arena } = index.snapshot();
		const indexed = arenaUnitFeatures(arena, 0);
		const score = (calls: Int32Array) =>
			scoreProbe(
				arena,
				{ ...indexed, calls, pathId: -1, nameId: -1, codeId: -1 },
				-1,
				{ minSimilarity: 0.35, structuralMinTokens: 50, limit: 5 },
				new ScoringScratch(arena.unitCount),
			).map(({ callSimilarity }) => callSimilarity);
		expect(score(indexed.calls.slice(0, 2))).toEqual([]);
		expect(score(indexed.calls)).toEqual([1, 1]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("memoizes held verification refusals per obligation and candidate and clears them on bindHost", async () => {
	const candidate = { id: "cand-1", scope: process.cwd(), kind: "repository" } as const;
	let snapshot: SemanticVerificationSnapshot | undefined;
	const host = {
		getReceiverId: () => "recv-1",
		getCandidate: () => candidate,
		getCandidateScope: () => candidate.scope,
		captureCandidate: vi.fn(async () => candidate),
		captureFence: () => () => true,
		storage: {
			getBranchKey: () => "branch",
			readRecords: () => snapshot,
			appendRecord: (_k: string, v: SemanticVerificationSnapshot) => {
				snapshot = v;
			},
		},
	};
	const judge = vi.fn(async () => ({
		id: "j1",
		answers: {
			verification_operation_safe: { noul: 0.05 },
			verification_operation_effects_missing: { noul: 0.9 },
			verification_operation_advances_finding: { noul: 0.05 },
			verification_operation_unrequested: { noul: 0.9 },
		},
	}));
	const coordinator = new VerificationCoordinator(host, judge);
	coordinator.require("peer_review", ["Check invariant"]);
	const invoke = vi.fn(async () => ({ content: [], details: {} }));
	const refused = () =>
		expect(
			coordinator.executeOperation(
				{ tool: "bash", args: { command: "node script.mjs" }, cwd: process.cwd() },
				invoke,
			),
		).rejects.toThrow("same_lane_verification_required");
	await refused();
	// A fresh decision checks the candidate before and after judgment. A memoized refusal checks neither.
	expect(host.captureCandidate).toHaveBeenCalledTimes(2);
	expect(judge).toHaveBeenCalledTimes(1);
	host.captureCandidate.mockClear();
	judge.mockClear();
	await refused();
	expect(host.captureCandidate).not.toHaveBeenCalled();
	expect(judge).not.toHaveBeenCalled();
	coordinator.bindHost(host);
	await refused();
	expect(host.captureCandidate).toHaveBeenCalledTimes(2);
	expect(judge).toHaveBeenCalledTimes(1);
	expect(invoke).not.toHaveBeenCalled();
});
