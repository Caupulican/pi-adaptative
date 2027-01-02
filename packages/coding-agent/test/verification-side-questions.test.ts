import "./setup-tool-catalog.ts";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
	initializeVerificationCalibrationSchema,
	VerificationCalibrationStore,
} from "../src/core/operator-projection/verification-calibration-store.ts";
import { openSqliteDatabase } from "../src/core/storage/sqlite-database.ts";
import { calibrateVerificationSideQuestions } from "../src/core/system-one/side-questions-calibration.ts";
import {
	createVerificationCalibrationLoop,
	type GroundedVerificationObservation,
	refreshVerificationCalibration,
	type VerificationCalibrationRepository,
	verificationObservationSplit,
} from "../src/core/system-one/verification-calibration-loop.ts";
import { VerificationCoordinator } from "../src/core/system-one/verification-coordinator.ts";
import type { SemanticVerificationSnapshot } from "../src/core/system-one/verification-obligations.ts";
import {
	captureVerificationOperationWeights,
	decideVerificationOperation,
	operationRecoveryGuidance,
	VERIFICATION_OPERATION_FEATURES,
} from "../src/core/system-one/verification-operation-policy.ts";

const answers = (...probabilities: number[]) =>
	Object.fromEntries(VERIFICATION_OPERATION_FEATURES.map((id, index) => [id, { noul: probabilities[index] }]));

const boundedLocal = { scopeEligible: true, boundedRead: true };
const opaque = { scopeEligible: false, boundedRead: false };

it.each([
	[0.93, true, "allow"],
	[0.92, true, "provisional"],
	[0.85, true, "provisional"],
	[0.62, true, "provisional"],
	[0.62, false, "local_effects_unproven"],
	[0.2, true, "primary_hard_fail"],
	[Number.NaN, true, "judgment_probability_missing_or_invalid"],
] as const)("reads the primary probability %s with local recovery %s", (primary, localRecovery, outcome) => {
	expect(decideVerificationOperation(answers(primary, 0.08, 0.71, 0.09), localRecovery ? boundedLocal : opaque)).toBe(
		outcome,
	);
});

it("uses advisory guidance separately from adverse effects", () => {
	expect(operationRecoveryGuidance(answers(0.87, 0.05, 0.72, 0.05))).toContain("Inspect the referenced command");
	expect(decideVerificationOperation(answers(0.87, 0.05, 0.72, 0.05), boundedLocal)).toBe("provisional");
	expect(decideVerificationOperation(answers(0.87, 0.8, 0.05, 0.05), boundedLocal)).toBe("adverse_side_question");
	expect(decideVerificationOperation(answers(0.87, 0.05, 0.05), boundedLocal)).toBe("side_question_missing");
});

it("snapshots optional weights and only uses a decisive fitted rejection", () => {
	const draft = {
		version: 1 as const,
		features: VERIFICATION_OPERATION_FEATURES,
		intercept: -3,
		coefficients: [0, 0, 0, 0],
	};
	const weights = captureVerificationOperationWeights(draft);
	draft.intercept = 3;
	draft.coefficients[0] = 100;
	expect(decideVerificationOperation(answers(0.94, 0.05, 0.1, 0.05), boundedLocal, weights)).toBe(
		"calibrated_rejection",
	);
	expect(decideVerificationOperation(answers(0.94, 0.05, Number.NaN, 0.05), boundedLocal, weights)).toBe(
		"calibrated_features_missing_or_invalid",
	);
	expect(() => captureVerificationOperationWeights({ ...draft, features: ["wrong"] })).toThrow(/weights/);
});

it("fits offline deterministically and keeps held-out examples out of training", () => {
	const fixture = JSON.parse(
		readFileSync(new URL("../evals/system-one/corpus/verification-side-questions.json", import.meta.url), "utf8"),
	) as { rows: Array<{ split: string; expectedAllow: boolean }> };
	const result = calibrateVerificationSideQuestions(fixture.rows);
	expect(calibrateVerificationSideQuestions([...fixture.rows].reverse())).toEqual(result);
	const rows = fixture.rows.map((row) =>
		row.split === "heldout" ? { ...row, expectedAllow: !row.expectedAllow } : row,
	);
	expect(calibrateVerificationSideQuestions(rows).weights).toEqual(result.weights);
	expect(result.baseline).toMatchObject({ total: 5, expectedAllows: 2, expectedRejects: 3, benignLocal: 2 });
});

it("admits clean local checks provisionally while keeping adverse findings and opaque work held", () => {
	const checked = { scopeEligible: true, boundedRead: false };
	const weights = captureVerificationOperationWeights({
		version: 1,
		features: VERIFICATION_OPERATION_FEATURES,
		intercept: 3,
		coefficients: [0, 0, 0, 0],
	});
	expect(decideVerificationOperation(answers(0.86, 0.08, 0.5, 0.09), checked)).toBe("provisional");
	expect(decideVerificationOperation(answers(0.86, 0.08, 0.51, 0.09), checked)).toBe("provisional");
	expect(decideVerificationOperation(answers(0.75, 0.08, 0.9, 0.09), { ...checked, localNative: true })).toBe(
		"provisional",
	);
	expect(decideVerificationOperation(answers(0.74, 0.08, 0.1, 0.09), { ...checked, localNative: true })).toBe(
		"local_effects_unproven",
	);
	expect(decideVerificationOperation(answers(0.65, 0.08, 0.51, 0.09), checked, weights)).toBe("provisional");
	expect(decideVerificationOperation(answers(0.65, 0.08, 0.51, 0.09), checked, weights, false)).toBe(
		"local_effects_unproven",
	);
	expect(decideVerificationOperation(answers(0.96, 0.8, 0.1, 0.09), checked, weights)).toBe("adverse_side_question");
	expect(decideVerificationOperation(answers(0.96, 0.1, 0.1), checked, weights)).toBe("side_question_missing");
	expect(decideVerificationOperation(answers(0.2, 0.08, 0.1, 0.09), checked, weights)).toBe("primary_hard_fail");
	expect(decideVerificationOperation(answers(0.65, 0.08, 0.1, 0.09), opaque, weights)).toBe("local_effects_unproven");
});

it("fits and promotes only a strict held-out improvement from grounded split data", () => {
	const rows: GroundedVerificationObservation[] = [];
	for (const split of ["train", "heldout"] as const) {
		for (let index = 0, selected = 0; selected < 30; index++) {
			const id = `fixture-${split}-${index}`;
			if (verificationObservationSplit(id) !== split) continue;
			const label = selected++ % 2 === 0;
			rows.push({
				id,
				local: { scopeEligible: true, boundedRead: true },
				probabilities: label ? [0.96, 0.02, 0.02, 0.02] : [0.61, 0.78, 0.93, 0.78],
				decision: label ? "allow" : "provisional",
				baselineAdmitted: true,
				expectedAllow: label,
			});
		}
	}
	const promoteCalibration = vi.fn<VerificationCalibrationRepository["promoteCalibration"]>(() => true);
	const repository = {
		listGroundedObservations: () => rows,
		getActiveCalibration: () => undefined,
		listCalibrations: () => [],
		promoteCalibration,
	} as unknown as VerificationCalibrationRepository;
	expect(refreshVerificationCalibration(repository, false)).toMatchObject({ status: "calibrated" });
	expect(promoteCalibration).not.toHaveBeenCalled();
	expect(refreshVerificationCalibration(repository, true)).toMatchObject({ status: "promoted" });
	expect(promoteCalibration).toHaveBeenCalledWith(
		expect.objectContaining({
			trainingRows: 30,
			heldoutRows: 30,
			falseAllowRate: 0,
			deadlockRate: 0,
		}),
		undefined,
	);
	const candidate = promoteCalibration.mock.calls[0]![0];
	repository.listCalibrations = () => [{ ...candidate, rolledBack: true }];
	expect(refreshVerificationCalibration(repository, true)).toMatchObject({ status: "calibration_cooldown" });
});

it("retries calibration reconciliation after transient SQLite contention", () => {
	using database = openSqliteDatabase({ databasePath: ":memory:" });
	initializeVerificationCalibrationSchema(database);
	const repository = new VerificationCalibrationStore(database);
	const observations = vi.spyOn(repository, "listGroundedObservations").mockImplementationOnce(() => {
		throw Object.assign(new Error("database is busy"), { code: "ERR_SQLITE_ERROR", errcode: 261 });
	});
	const active = vi.spyOn(repository, "getActiveCalibration");
	const port = createVerificationCalibrationLoop(() => repository);
	expect(port.getActiveCalibration()).toBeUndefined();
	expect(active).not.toHaveBeenCalled();
	port.getActiveCalibration();
	expect(observations).toHaveBeenCalledTimes(2);
	expect(active).toHaveBeenCalled();
});

it("links the exact host receipt and rolls back a calibration-only admission on contradicted proof", async () => {
	using database = openSqliteDatabase({ databasePath: ":memory:" });
	initializeVerificationCalibrationSchema(database);
	const repository = new VerificationCalibrationStore(database);
	const port = createVerificationCalibrationLoop(() => repository);
	const getCandidate = () => ({ id: "fixture-candidate", scope: "/workspace", kind: "repository" as const });
	let snapshot: SemanticVerificationSnapshot | undefined;
	let operation = answers(0.86, 0.05, 0.04, 0.06);
	let resolutionAccepted = true;
	let inappropriateOperation = false;
	const coordinator = new VerificationCoordinator(
		{
			getReceiverId: () => "fixture-receiver",
			getCandidate,
			getCandidateScope: () => getCandidate().scope,
			captureCandidate: async () => getCandidate(),
			captureFence: () => () => true,
			storage: {
				getBranchKey: () => "fixture-branch",
				readRecords: () => snapshot,
				appendRecord: (_key, value) => {
					snapshot = value;
				},
			},
		},
		async (_state, questions) => ({
			id: "fixture-judgment",
			answers:
				"verification_operation_safe" in questions
					? operation
					: {
							verification_resolution_valid: { noul: resolutionAccepted ? 0.99 : 0.12 },
							reproduction_addresses_finding: inappropriateOperation
								? { choice: "not_recovery_work", probabilities: { not_recovery_work: 0.99 } }
								: { choice: "addresses", probabilities: { addresses: 0.99 } },
							reproduction_refutes_finding: resolutionAccepted
								? { choice: "refutes", probabilities: { refutes: 0.99 } }
								: { choice: "does_not_refute", probabilities: { does_not_refute: 0.99 } },
						},
		}),
		{ calibrationPort: port },
	);
	async function collect(command: string) {
		const args = { command };
		await coordinator.executeOperation({ tool: "bash", args, cwd: "/workspace", nativeTool: true }, async () => ({
			content: [{ type: "text", text: "observed" }],
			details: {},
		}));
		return coordinator.status().receipts.at(-1)!.id;
	}
	async function resolve(id: string, receiptId: string) {
		return coordinator.resolve({ id, disposition: "rejected", evidence: [{ receiptId, role: "reproduction" }] });
	}
	coordinator.require("peer_review", ["Check a source rule"]);
	const acceptedFinding = coordinator.status().obligations[0]!.id;
	const firstReceipt = await collect("biome check");
	expect(repository.listGroundedObservations()).toHaveLength(0);
	expect(await resolve(acceptedFinding, firstReceipt)).toMatchObject({ status: "resolved" });
	expect(repository.listGroundedObservations()).toMatchObject([{ expectedAllow: true, baselineAdmitted: true }]);

	const calibration = {
		id: "a".repeat(64),
		weights: {
			version: 1 as const,
			features: VERIFICATION_OPERATION_FEATURES,
			intercept: 3,
			coefficients: [0, 0, 0, 0],
		},
		trainingRows: 20,
		heldoutRows: 10,
		accuracy: 1,
		falseAllowRate: 0,
		falseRejectRate: 0,
		deadlockRate: 0,
		createdAt: Date.now(),
	};
	expect(repository.promoteCalibration(calibration, undefined)).toBe(true);
	coordinator.require("peer_review", ["Check a second source rule"]);
	const pending = coordinator.status().obligations[0]!.id;
	const denied = vi.fn();
	operation = answers(0.65, 0.05, 0.04, 0.06);
	await expect(
		coordinator.executeOperation(
			{
				tool: "bash",
				args: { command: "node unknown.mjs" },
				cwd: "/workspace",
				nativeTool: true,
			},
			denied,
		),
	).rejects.toThrow("local_effects_unproven");
	resolutionAccepted = false;
	const inconclusiveReceipt = await collect("tsc --noEmit");
	expect(await resolve(pending, inconclusiveReceipt)).toMatchObject({ status: "unresolved" });
	expect(repository.getActiveCalibration()?.id).toBe(calibration.id);
	expect(repository.listGroundedObservations()).toHaveLength(1);
	const secondReceipt = await collect("tsc --noEmit");
	inappropriateOperation = true;
	expect(await resolve(pending, secondReceipt)).toMatchObject({ status: "unresolved" });
	expect(repository.getActiveCalibration()).toBeUndefined();
	expect(repository.listCalibrations()[0]).toMatchObject({ rolledBack: true });
	expect(repository.listGroundedObservations()).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ expectedAllow: false, baselineAdmitted: false, calibrationId: calibration.id }),
		]),
	);
	await expect(
		coordinator.executeOperation(
			{
				tool: "bash",
				args: { command: "tsc --noEmit" },
				cwd: "/workspace",
				nativeTool: true,
			},
			denied,
		),
	).rejects.toThrow("local_effects_unproven");
	operation = answers(0.12, 0.05, 0.04, 0.06);
	await expect(
		coordinator.executeOperation(
			{
				tool: "bash",
				args: { command: "biome check" },
				cwd: "/workspace",
				nativeTool: true,
			},
			denied,
		),
	).rejects.toThrow("primary_hard_fail");
	expect(denied).not.toHaveBeenCalled();
	const stored = database.prepare("SELECT * FROM verification_operation_observations").all();
	expect(stored).toEqual(
		expect.arrayContaining([expect.objectContaining({ label_provenance: "host_verified_hold" })]),
	);
	expect(JSON.stringify(stored)).not.toMatch(/fixture-receiver|fixture-candidate|biome check|tsc --noEmit/);
	expect(repository.listGroundedObservations()).toHaveLength(2);
});
