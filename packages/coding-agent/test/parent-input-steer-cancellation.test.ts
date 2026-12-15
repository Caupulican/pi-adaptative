import { expect, it, vi } from "vitest";
import type { ParentInputDelivery } from "../src/core/parent-input-delivery.ts";
import { ParentInputSteerController } from "../src/core/parent-input-steer.ts";
import type { SessionManager } from "../src/kernel/session/session-manager.ts";

const input: ParentInputDelivery = {
	deliveryId: "notice",
	payloadDigest: "digest",
	origin: { sessionId: "session", leafId: "leaf" },
	message: { customType: "notice", content: "watch failed", display: true, details: {} },
	mode: "steer",
};

it("removes an aborted notice waiting on a busy foreground before any steering", async () => {
	const manager = {
		getBranch: () => [],
		getParentInput: () => undefined,
		getActiveParentInputWake: () => undefined,
		captureBranchContext: () => () => {},
	} as unknown as SessionManager;
	const steer = vi.fn();
	const controller = new ParentInputSteerController({
		foreground: { isForegroundOccupied: true },
		getSessionManager: () => manager,
		steer,
		deliverDurable: vi.fn(),
		assertAcceptable: () => {},
	});
	const abort = new AbortController();
	const result = controller.deliver(input, { signal: abort.signal });
	abort.abort(new Error("watch canceled"));
	await expect(result).rejects.toThrow("watch canceled");
	controller.flush();
	expect(steer).not.toHaveBeenCalled();
	controller.shutdown();
});

it("withdraws an unconsumed queued steer on cancellation", async () => {
	const manager = {
		getBranch: () => [],
		getParentInput: () => undefined,
		getActiveParentInputWake: () => undefined,
		captureBranchContext: () => () => {},
	} as unknown as SessionManager;
	const withdraw = vi.fn(() => true);
	const abandon = vi.fn();
	const controller = new ParentInputSteerController({
		foreground: { isForegroundOccupied: true },
		getSessionManager: () => manager,
		steer: () => ({ accepted: new Promise<void>(() => {}), withdraw, abandon }),
		deliverDurable: vi.fn(),
		assertAcceptable: () => {},
	});
	const abort = new AbortController();
	const result = controller.deliver(input, { signal: abort.signal });
	controller.flush();
	abort.abort(new Error("watch canceled"));
	await expect(result).rejects.toThrow("watch canceled");
	expect(withdraw).toHaveBeenCalledOnce();
	expect(abandon).toHaveBeenCalledOnce();
	controller.shutdown();
});

it("keeps an already-consumed steer until its saved receipt is known", async () => {
	let branch: unknown[] = [];
	let confirm!: () => void;
	const accepted = new Promise<void>((resolve) => {
		confirm = resolve;
	});
	const manager = {
		getBranch: () => branch,
		getParentInput: () => undefined,
		getActiveParentInputWake: () => undefined,
		captureBranchContext: () => () => {},
		getSessionId: () => "session",
	} as unknown as SessionManager;
	const controller = new ParentInputSteerController({
		foreground: { isForegroundOccupied: true },
		getSessionManager: () => manager,
		steer: () => ({ accepted, withdraw: () => false, abandon: vi.fn() }),
		deliverDurable: vi.fn(),
		assertAcceptable: () => {},
	});
	const abort = new AbortController();
	const result = controller.deliver(input, { signal: abort.signal });
	controller.flush();
	abort.abort(new Error("watch canceled"));
	branch = [
		{
			id: "saved",
			type: "custom_message",
			details: { steeredDelivery: { deliveryId: "notice", payloadDigest: "digest" } },
		},
	];
	confirm();
	await expect(result).resolves.toEqual({ entryId: "saved", sessionId: "session" });
	controller.shutdown();
});

it("rejects a waiting steer when the session branch changes before admission", async () => {
	let changed = false;
	const manager = {
		getBranch: () => [],
		getParentInput: () => undefined,
		getActiveParentInputWake: () => undefined,
		captureBranchContext: () => () => {
			if (changed) throw new Error("branch changed");
		},
	} as unknown as SessionManager;
	const steer = vi.fn();
	const controller = new ParentInputSteerController({
		foreground: { isForegroundOccupied: true },
		getSessionManager: () => manager,
		steer,
		deliverDurable: vi.fn(),
		assertAcceptable: () => {},
	});
	const result = controller.deliver(input);
	changed = true;
	controller.flush();
	await expect(result).rejects.toThrow("branch changed");
	expect(steer).not.toHaveBeenCalled();
	controller.shutdown();
});
