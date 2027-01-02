import { afterEach, expect, it, vi } from "vitest";
import { WorkerReceiptDelivery } from "../src/core/delegation/worker-receipt-delivery.ts";
import { WorkerReceiptParentLedger } from "../src/core/delegation/worker-receipt-parent-ledger.ts";

vi.mock("../src/core/orchestration/worker-receipt-publication.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/core/orchestration/worker-receipt-publication.ts")>()),
	deliverableWorkerReceipt: () => ({ publication: { attemptId: "a" }, parentReviewRequired: false }),
}));

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it("retries a failed acknowledgement without another event and stops after success", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const acknowledgement = { receiptId: "r", resultId: "result", factsDigest: "digest", parentEntryId: "entry" };
	const publish = vi.spyOn(WorkerReceiptParentLedger.prototype, "publish").mockReturnValue(acknowledgement);
	const acknowledge = vi.fn().mockImplementationOnce(() => {
		throw new Error("temporary");
	});
	const delivery = new WorkerReceiptDelivery({
		runtime: { getSnapshot: () => ({ attempts: { a: { attemptId: "a" } } }), acknowledgeWorkerReceipts: acknowledge },
		getSessionManager: () => ({ onEntriesPersisted: () => () => {} }),
		subscribe: () => () => {},
		isDisposed: () => false,
		warn: () => {},
	} as never);
	await Promise.resolve();
	expect(acknowledge).toHaveBeenCalledExactlyOnceWith("a", acknowledgement);
	expect(publish).toHaveBeenCalledTimes(1);
	vi.advanceTimersByTime(1_000);
	await Promise.resolve();
	expect(acknowledge).toHaveBeenCalledTimes(2);
	expect(acknowledge).toHaveBeenLastCalledWith("a", acknowledgement);
	expect(publish).toHaveBeenCalledTimes(2);
	expect(vi.getTimerCount()).toBe(0);
	vi.advanceTimersByTime(10_000);
	await Promise.resolve();
	expect(acknowledge).toHaveBeenCalledTimes(2);
	expect(publish).toHaveBeenCalledTimes(2);
	delivery.dispose();
});
