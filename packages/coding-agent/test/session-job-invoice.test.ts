import { expect, it } from "vitest";
import { EMPTY_ATTEMPT_USAGE } from "../src/core/orchestration/attempt-usage.ts";
import { placedJobTurnOrigin } from "../src/core/remote/job-protocol.ts";
import { sessionJobPorts } from "../src/core/remote/session-job-ports.ts";

it("does not treat an empty registered attempt as an executor invoice", () => {
	const baseline = { ...EMPTY_ATTEMPT_USAGE, providerRequestsOpened: 0, providerRequestsClosed: 0 };
	const total = { ...baseline };
	const generation = { fencingToken: 1, baseline, reported: total };
	const attempt = {
		status: "cancelled",
		dispatch: {
			turnOrigin: placedJobTurnOrigin("peer", "job"),
			executionContract: { worker: { modelBinding: { provider: "fixture", modelId: "priced" } } },
		},
		checkpointIds: [],
		usageAccounting: { total, generations: { lease: generation } },
	};
	const session = { getStoredTaskRuntimeSnapshot: () => ({ attempts: { worker: attempt }, checkpoints: {} }) };
	const deps = {
		standing: { ownsProcessSingletons: true },
		hostedChannels: false,
	};
	const ports = sessionJobPorts(
		deps as unknown as Parameters<typeof sessionJobPorts>[0],
		session as unknown as Parameters<typeof sessionJobPorts>[1],
		() => false,
	);
	expect(ports.attemptInvoice?.("worker", "peer/job")).toBeUndefined();
	// An observed subscription receipt can prove a zero metered invoice.
	Object.assign(total, { totalTokens: 5, meteredCostUsd: 0, providerRequestsOpened: 1 });
	expect(ports.attemptInvoice?.("worker", "peer/job")).toBeUndefined();
	Object.assign(total, { providerRequestsClosed: 1 });
	expect(ports.attemptInvoice?.("worker", "other/job")).toBeUndefined();
	expect(ports.attemptInvoice?.("worker", "peer/job")).toEqual({ costUsd: 0, meteredCostUsd: 0, totalTokens: 5 });
	attempt.status = "running";
	expect(ports.attemptInvoice?.("worker", "peer/job")).toBeUndefined();
});
