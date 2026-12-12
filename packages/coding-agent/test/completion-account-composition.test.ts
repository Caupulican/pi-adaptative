import { expect, it } from "vitest";
import {
	type AccountContext,
	accountOutcome,
	checkCompletionAccount,
} from "../src/core/system-one/completion-account.ts";
import type { Observation } from "../src/core/system-one/types.ts";

function observation(id: string, text: string): Observation {
	return {
		id: `OBS-${id}`,
		text,
		source: { kind: "tool_output", locator: "trace", content_hash: id, trust: "authoritative" },
		freshness: "fresh",
		status: "observed",
	};
}

it("judges a regression against the cited check's own current observations in receipt order", () => {
	const first = observation("pass", "Newer check passed");
	const last = observation("replay", "Older failure arrived and the goal stayed complete");
	const stale = observation("old", "Superseded output");
	stale.freshness = "stale";
	const untrusted = observation("summary", "Unconfirmed assertion");
	untrusted.source.trust = "repository_untrusted_text";
	const context: AccountContext = {
		objective: "Keep the newest result across replay",
		acceptance: [],
		changedPaths: [],
		patch: "",
		state: {
			observations: [last, stale, untrusted, observation("unrelated", "Different run"), first],
			verification: [
				{
					id: "VR-check",
					kind: "integration_test",
					status: "passed",
					timestamp: "2026-11-27T00:00:00.000Z",
					command: "review replay",
					observation_ids: [first.id, stale.id, untrusted.id, "OBS-missing", last.id, last.id],
				},
			],
		},
	};
	const review = (evidenceIds: string[]) =>
		checkCompletionAccount(
			{
				changes: [],
				assumptions: [],
				regressions: [{ path: "A late failure cannot undo a newer pass", evidenceIds }],
			},
			context,
			{ repositoryOutcome: true, isBugFix: false },
		);
	const checked = review(["VR-check"]);
	expect(checked.failures).toEqual([]);
	expect(checked.claims).toHaveLength(1);
	const claim = checked.claims[0]!;
	expect(claim.statement).toContain("combined outcome and relevant ordering");
	expect(claim.evidence.split("\n")).toEqual([
		"VR-check: [harness verification passed] review replay",
		"[verified] Newer check passed (trace)",
		"[verified] Older failure arrived and the goal stayed complete (trace)",
	]);
	expect(accountOutcome({ refuted: [], unsettled: [claim] }, new Map()).failures[0]).toMatchObject({
		id: "account_unsettled:regression",
		required_next_proof: expect.stringContaining("one workflow"),
	});

	first.id = "OBS-new-id";
	context.state.verification[0]!.observation_ids![0] = first.id;
	expect(review(["VR-check"]).claims[0]!.fingerprint).toBe(claim.fingerprint);

	last.status = "superseded";
	first.freshness = "invalidated";
	const revised = review(["VR-check", "old"]).claims[0]!;
	expect(revised.evidence).not.toMatch(/Newer check|Older failure|Superseded output/);
	expect(review(["VR-check"]).claims[0]!.fingerprint).not.toBe(claim.fingerprint);
	expect(review([first.id, "replay"]).failures[0]?.id).toBe("account_unverified_evidence:regression");
});
