import { expect, it } from "vitest";
import {
	captureVerificationArguments,
	SemanticVerificationObligationTracker,
	type SemanticVerificationSnapshot,
} from "../src/core/system-one/verification-obligations.ts";

function makeTracker() {
	let snapshot: SemanticVerificationSnapshot | undefined;
	let nextId = 0;
	const tracker = new SemanticVerificationObligationTracker(
		{
			getBranchKey: () => "fixture-branch",
			readRecords: () => snapshot,
			appendRecord: (_branchKey, next) => {
				snapshot = next;
			},
		},
		{
			createId: () => `fixture-${++nextId}`,
			now: () => "2026-12-14T00:00:00.000Z",
		},
	);
	return tracker;
}

function addReadReceipt(
	tracker: SemanticVerificationObligationTracker,
	callId: string,
	path: string,
	candidateId = "candidate-a",
): string {
	return tracker.recordReceipt({
		callId,
		receiverId: "fixture-receiver",
		candidateBefore: candidateId,
		candidateAfter: candidateId,
		succeeded: true,
		tool: "read",
		args: captureVerificationArguments({ path }),
		output: `contents of ${path}`,
	});
}

function preparedReadResolution() {
	const tracker = makeTracker();
	const { id } = tracker.open({
		source: "peer_review",
		reason: "Check the reviewed source rule.",
		receiverId: "fixture-receiver",
		candidateKind: "repository",
		candidateId: "candidate-a",
		scope: "/workspace",
	});
	const reproductionId = addReadReceipt(tracker, "reproduction", "src/reviewed.ts");
	const request = {
		id,
		receiverId: "fixture-receiver",
		candidateId: "candidate-a",
		disposition: "rejected" as const,
		evidence: [{ receiptId: reproductionId, role: "reproduction" as const }],
	};
	const prepared = tracker.prepareResolution(request);
	if (!prepared.ready) throw new Error(prepared.reason);

	return {
		tracker,
		request,
		judgment: {
			token: prepared.token,
			id: "fixture-judgment",
			accepted: true,
			confidence: 0.99,
		},
	};
}

it("keeps a prepared resolution when an unrelated read receipt arrives during judgment", () => {
	const { tracker, request, judgment } = preparedReadResolution();
	addReadReceipt(tracker, "unrelated-read", "docs/unrelated.md");

	expect(tracker.resolve({ ...request, judgment })).toEqual({ resolved: true });
	expect(tracker.status().obligations).toEqual([]);
});

it("refuses to apply a prepared judgment to different evidence on the same candidate", () => {
	const { tracker, request, judgment } = preparedReadResolution();
	const replacement = addReadReceipt(tracker, "replacement", "src/other.ts");

	expect(
		tracker.resolve({ ...request, evidence: [{ receiptId: replacement, role: "reproduction" }], judgment }),
	).toEqual({
		resolved: false,
		reason: "prepared_resolution_stale",
	});
	expect(tracker.status().obligations.map((item) => item.id)).toEqual([request.id]);
});

it("still rejects prepared proof after its obligation closes or its candidate changes", () => {
	const { tracker, request, judgment } = preparedReadResolution();
	expect(tracker.prepareResolution({ ...request, candidateId: "candidate-b" })).toMatchObject({
		ready: false,
		reason: "candidate_rejection_requires_passing_current_reproduction",
	});
	tracker.close({
		kind: "waived",
		candidateId: "candidate-a",
		reference: "fixture-owner-waiver",
		select: (obligation) => obligation.id === request.id,
	});
	expect(tracker.resolve({ ...request, judgment })).toEqual({ resolved: false, reason: "obligation_not_active" });
	expect(tracker.status().obligations).toEqual([]);
});
