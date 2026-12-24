import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createRepoGitDelivery } from "../src/core/objective-execution/delivery-proof.ts";
import { repositoryEffectForCall } from "../src/core/objective-execution/repository-effect.ts";
import {
	createSessionWorkEvidenceJournal,
	WORK_EVIDENCE_CUSTOM_TYPE,
} from "../src/core/system-one/session-work-diff.ts";
import { captureWorkBaseline, retainWorkBaseline } from "../src/core/system-one/work-diff.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

function initGitRepo(dir: string): void {
	execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
	writeFileSync(join(dir, "tracked.txt"), "initial\n");
	execFileSync("git", ["add", "tracked.txt"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
}

function workEvidenceEntries(manager: SessionManager) {
	return manager
		.getEntries()
		.filter((entry) => entry.type === "custom" && entry.customType === WORK_EVIDENCE_CUSTOM_TYPE);
}

it("exempts execute and search from top-level repository observation even when delivery is active", () => {
	for (const toolName of ["execute", "search", "lookup", "repo_read", "tool_task"]) {
		expect(repositoryEffectForCall({ toolName, args: {}, deliveryActive: true })).toBe("none");
	}
	expect(repositoryEffectForCall({ toolName: "bash", args: { command: "ls" }, deliveryActive: true })).toBe("observe");
	expect(repositoryEffectForCall({ toolName: "edit", args: { path: "a.ts" }, deliveryActive: true })).toBe(
		"typed_owned_write",
	);
	expect(repositoryEffectForCall({ toolName: "execute", args: {}, deliveryActive: true, hostEffect: "observe" })).toBe(
		"observe",
	);
});

it("flushes the real object store for scratch snapshots and retained refs without changing Git settings", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-snapshot-"));
	const repo = join(dir, "repo");
	const trace = join(dir, "trace.jsonl");
	try {
		mkdirSync(repo);
		initGitRepo(repo);
		const delivery = createRepoGitDelivery(repo);
		const config = join(repo, ".git", "config");
		const before = readFileSync(config, "utf8");
		vi.stubEnv("GIT_TRACE2_EVENT", trace.replaceAll("\\", "/"));
		vi.stubEnv("GIT_TRACE2_CONFIG_PARAMS", "core.fsync,core.fsyncmethod");
		writeFileSync(join(repo, "tracked.txt"), "after\n");
		const captured = await captureWorkBaseline(repo);
		await retainWorkBaseline(captured, "restart-recovery");
		writeFileSync(join(repo, "tracked.txt"), "next\n");
		const candidate = await delivery.certifyOwnedCandidate(["tracked.txt"]);
		expect(candidate.tree).not.toBe(captured.tree);
		expect(readFileSync(config, "utf8")).toBe(before);
		expect(execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: repo, encoding: "utf8" })).toBe("");

		const events = readFileSync(trace, "utf8")
			.trim()
			.split(/\r?\n/)
			.map((line) => JSON.parse(line));
		const writes = events.filter(
			({ event, name }) => event === "cmd_name" && ["hash-object", "write-tree", "add", "update-ref"].includes(name),
		);
		expect(writes.map(({ name }) => name)).toEqual(["hash-object", "write-tree", "update-ref", "add", "write-tree"]);
		for (const { sid } of writes) {
			const settings = Object.fromEntries(
				events
					.filter((item) => item.sid === sid && item.event === "def_param" && item.scope === "command")
					.map((item) => [item.param.toLowerCase(), item.value]),
			);
			expect(settings).toMatchObject({ "core.fsync": "all", "core.fsyncmethod": "fsync" });
		}
	} finally {
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("avoids full-snapshot bloat on no-op observations while preserving crash recovery", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-session-work-diff-"));
	try {
		initGitRepo(dir);
		const roots = ownerSessionStorageRoots(dir);
		const manager = SessionManager.create(dir, roots);
		const journal = createSessionWorkEvidenceJournal(() => manager);
		const objectiveId = "obj-1";

		const baseline = await journal.ensureBaseline(objectiveId, dir);
		expect(baseline.baselineStatus).toBe("captured");
		const entriesAfterBaseline = workEvidenceEntries(manager).length;
		expect(entriesAfterBaseline).toBe(1);

		// Pre-mutation open/close writes compact delta records instead of full scope snapshots.
		await journal.openObservation(objectiveId, baseline.repositoryRoot, "obs-1", {
			effect: "observe",
			branchAnchor: baseline.branchAnchor,
		});
		await journal.closeObservation(objectiveId, baseline.repositoryRoot, "obs-1", baseline.branchAnchor);
		const entriesAfterNoop = workEvidenceEntries(manager);
		expect(
			entriesAfterNoop
				.slice(entriesAfterBaseline)
				.every((e) => (e as { data?: { version?: number } }).data?.version === 2),
		).toBe(true);
		expect(journal.getWorkEvidence(objectiveId)).toEqual([
			{ repositoryRoot: baseline.repositoryRoot, baseline: expect.any(Object), changedPaths: [] },
		]);

		// Interrupted pre-mutation observation survives reopen and recovers real repo mutations.
		await journal.openObservation(objectiveId, baseline.repositoryRoot, "obs-crash", {
			effect: "observe",
			branchAnchor: baseline.branchAnchor,
		});
		writeFileSync(join(dir, "tracked.txt"), "mutated before crash\n");
		manager.flushBufferedEntries();

		const reopened = SessionManager.open(manager.getSessionFile()!, roots);
		const reopenedJournal = createSessionWorkEvidenceJournal(() => reopened);
		expect(reopenedJournal.getWorkEvidence(objectiveId)).toEqual([
			expect.objectContaining({
				repositoryRoot: baseline.repositoryRoot,
				observedMutation: true,
				pathScope: "repository",
				diagnostic: "repository_observation_terminal_missing",
			}),
		]);

		await reopenedJournal.recoverObservations(objectiveId, []);
		expect(reopenedJournal.getWorkEvidence(objectiveId)).toEqual([
			{
				repositoryRoot: baseline.repositoryRoot,
				baseline: expect.any(Object),
				changedPaths: [],
				observedMutation: true,
				pathScope: "repository",
			},
		]);

		// Once full-repository mutation evidence is durable on disk, subsequent no-op cycles append zero entries.
		const countAfterRecovery = workEvidenceEntries(reopened).length;
		const postBranchAnchor = JSON.stringify({
			sessionId: reopened.getSessionId(),
			leafId: reopened.getLeafId(),
		});
		await reopenedJournal.openObservation(objectiveId, baseline.repositoryRoot, "obs-2", {
			effect: "observe",
			branchAnchor: postBranchAnchor,
		});
		expect(reopenedJournal.getWorkEvidence(objectiveId)[0]?.diagnostic).toBe(
			"repository_observation_terminal_missing",
		);
		await reopenedJournal.closeObservation(objectiveId, baseline.repositoryRoot, "obs-2", postBranchAnchor);
		await reopenedJournal.recordObservedChange(objectiveId, baseline.repositoryRoot, [], {
			operationSucceeded: true,
			effect: "observe",
			observedMutation: true,
			branchAnchor: postBranchAnchor,
		});
		expect(workEvidenceEntries(reopened).length).toBe(countAfterRecovery);
		expect(reopenedJournal.getWorkEvidence(objectiveId)).toEqual([
			{
				repositoryRoot: baseline.repositoryRoot,
				baseline: expect.any(Object),
				changedPaths: [],
				observedMutation: true,
				pathScope: "repository",
			},
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("recovers transient snapshot diagnostics even when sibling observations are pending, while rejecting unrecoverable ones", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-session-work-diff-race-"));
	try {
		initGitRepo(dir);
		const roots = ownerSessionStorageRoots(dir);
		const manager = SessionManager.create(dir, roots);
		const journal = createSessionWorkEvidenceJournal(() => manager);
		const objectiveId = "obj-race";

		const baseline = await journal.ensureBaseline(objectiveId, dir);
		const scope = journal.getWorkEvidence(objectiveId)[0]!;
		await journal.openObservation(objectiveId, baseline.repositoryRoot, "obs-live", {
			effect: "typed_owned_write",
			branchAnchor: baseline.branchAnchor,
		});
		await journal.recordObservedChange(objectiveId, baseline.repositoryRoot, ["tracked.txt"], {
			operationSucceeded: false,
			effect: "typed_owned_write",
			observedMutation: true,
			diagnostic: "repository_fingerprint_unavailable",
			branchAnchor: baseline.branchAnchor,
		});
		// Re-open the live sibling marker so pendingObservationIds is non-empty alongside the recoverable diagnostic.
		await journal.openObservation(objectiveId, baseline.repositoryRoot, "obs-sibling", {
			effect: "typed_owned_write",
			branchAnchor: baseline.branchAnchor,
		});
		const retried = await journal.ensureBaseline(objectiveId, dir);
		expect(retried.baselineStatus).toBe("captured");
		expect(retried.created).toBe(false);
		const recoveredScope = journal.getWorkEvidence(objectiveId)[0]!;
		expect(recoveredScope.diagnostic).toBe("repository_observation_terminal_missing");
		expect(recoveredScope.pendingObservationIds).toEqual(["obs-live", "obs-sibling"]);
		expect(recoveredScope.pathScope).toBe("repository");
		expect(recoveredScope.baseline).toEqual(scope.baseline);

		// A recoverable diagnostic without any pending observation is also cleared by recoverObservations.
		await journal.closeObservation(objectiveId, baseline.repositoryRoot, "obs-live", baseline.branchAnchor);
		await journal.closeObservation(objectiveId, baseline.repositoryRoot, "obs-sibling", baseline.branchAnchor);
		await journal.recordObservedChange(objectiveId, baseline.repositoryRoot, [], {
			operationSucceeded: false,
			effect: "observe",
			observedMutation: true,
			diagnostic: "repository_fingerprint_unstable",
			branchAnchor: baseline.branchAnchor,
		});
		await journal.recoverObservations(objectiveId, []);
		expect(journal.getWorkEvidence(objectiveId)[0]?.diagnostic).toBeUndefined();

		// Non-recoverable diagnostic must still block further baseline capture.
		await journal.recordObservedChange(objectiveId, baseline.repositoryRoot, [], {
			operationSucceeded: false,
			effect: "observe",
			observedMutation: true,
			diagnostic: "baseline_capture_unstable",
			branchAnchor: baseline.branchAnchor,
		});
		await expect(journal.ensureBaseline(objectiveId, dir)).rejects.toThrow(
			/Recover the original repository baseline before further mutation/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
