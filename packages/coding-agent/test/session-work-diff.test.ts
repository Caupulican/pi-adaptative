import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { repositoryEffectForCall } from "../src/core/objective-execution/repository-effect.ts";
import {
	createSessionWorkEvidenceJournal,
	WORK_EVIDENCE_CUSTOM_TYPE,
} from "../src/core/system-one/session-work-diff.ts";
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
