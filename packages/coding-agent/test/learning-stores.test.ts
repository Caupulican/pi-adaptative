import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AutoLearnHandoffStore } from "../src/core/learning/auto-learn-handoff-store.ts";
import type { AutoLearnHandoffRecord } from "../src/core/learning/auto-learn-proposals.ts";
import { type DurableLearningClaimToken, DurableLearningState } from "../src/core/learning/durable-learning-state.ts";
import {
	createLearningAuditId,
	getLearningAuditSnapshots,
	type LearningAuditRecord,
} from "../src/core/learning/learning-audit.ts";
import { LearningWriteJournal } from "../src/core/learning/learning-write-journal.ts";
import { isLearningJournalOwner } from "../src/core/learning/learning-write-record.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-learning-stores-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("keeps legacy learning journal hosts while validating optional process identity", () => {
	const legacy = { host: "fixture", pid: 42 };
	expect(isLearningJournalOwner(legacy)).toBe(true);
	expect(isLearningJournalOwner({ ...legacy, startTime: "123", machineId: "a".repeat(32) })).toBe(true);
	for (const invalid of [
		{ host: undefined, hostname: "fixture" },
		{ pid: 0 },
		{ startTime: 123 },
		{ machineId: "bad" },
	]) {
		expect(isLearningJournalOwner({ ...legacy, ...invalid })).toBe(false);
	}
});

it("rejects duplicate write admission without cancelling the original or reopening a settled effect", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(root), root);
	const journal = new LearningWriteJournal({
		getAgentDir: () => root,
		getSessionManager: () => manager,
		isDisposed: () => false,
	});
	const audit: LearningAuditRecord = {
		id: createLearningAuditId(),
		proposalId: "test-1",
		layer: "skill",
		action: "apply",
		summary: "Review",
		reasonCode: "eligible_auto_apply",
		decision: {
			kind: "apply",
			confidence: 1,
			requiresApproval: false,
			reasonCode: "eligible_auto_apply",
			summary: "Review",
		},
		createdAt: new Date().toISOString(),
	};
	const base = manager.appendCustomEntry("base", {});
	const first = journal.begin(journal.capture(), audit);
	expect(first).toBeDefined();
	expect(journal.begin(journal.capture(), audit)).toBeUndefined();
	const intent = manager.getLeafId()!;
	manager.branch(base);
	manager.appendCustomEntry("sibling", {});
	expect(journal.settle(first!, audit)).toBe(false);
	expect(getLearningAuditSnapshots(manager.getEntries())).toEqual([]);
	manager.branch(intent);
	journal.recover();
	expect(journal.begin(journal.capture(), audit)).toBeUndefined();
	expect(getLearningAuditSnapshots(manager.getEntries())).toEqual([audit]);
});

it("releases a failed cue and lets only the replacement token renew or complete it", () => {
	const state = DurableLearningState.forAgentDir(root);
	const versions = { runtimeVersion: "1", memoryPolicyVersion: "1" };
	const tokens: DurableLearningClaimToken[] = [];
	const owner = randomUUID();
	for (const outcome of ["failed", "attached", "coalesced"] as const) {
		expect(
			state.reconcileClaimAndAttach(versions, owner, (token) => {
				tokens.push(token);
				return outcome;
			}).status,
		).toBe(outcome);
	}
	expect(tokens[0].claimId).not.toBe(tokens[1].claimId);
	expect(tokens[2]).toEqual(tokens[1]);
	expect(state.renewClaim(tokens[0])).toBe(false);
	expect(state.releaseClaim(tokens[0])).toBe(false);
	expect(state.completeReview(tokens[0])).toBe(false);
	expect(state.renewClaim(tokens[1])).toBe(true);
	expect(state.completeReview(tokens[1])).toBe(true);
	expect(state.readSnapshot()?.resolvedTransitions).toBe(1);
});

it("requires the original claimed handoff before publication and again before acknowledgement", () => {
	const store = new AutoLearnHandoffStore(86_400_000);
	const record: AutoLearnHandoffRecord = {
		version: 1,
		kind: "auto",
		runId: "claim",
		sessionId: "parent",
		childSessionId: "learner",
		status: "parent_session_changed",
		verdict: "PASS",
		unappliedProposals: "[]",
		completedAt: new Date().toISOString(),
		exit: { code: 0, signal: null },
		entries: [],
		forwarded: [],
	};
	expect(store.publish(root, record).status).toBe("persisted");
	const owned = store.claim(root, record.runId, "next")!;
	const path = join(root, "claim.json.reoffer-owned");
	const change = () => writeFileSync(path, JSON.stringify({ ...record, detail: "changed" }));
	const restore = () => writeFileSync(path, JSON.stringify(record));
	const completed: AutoLearnHandoffRecord = {
		...record,
		status: "reported",
		reoffered: { sessionId: "next", at: record.completedAt },
	};
	change();
	expect(store.complete(owned.claim, completed)).toEqual({ status: "conflict", reason: "source_changed" });
	restore();
	expect(store.recover(root, record.runId, "next", Date.now()).status).toBe("persisted");
	change();
	expect(store.acknowledge(root, completed)).toBe(false);
	restore();
	expect(store.acknowledge(root, completed)).toBe(true);
});
