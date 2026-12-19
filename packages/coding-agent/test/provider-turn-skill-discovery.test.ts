import { expect, it, vi } from "vitest";
import { applyContextGc } from "../src/core/context/context-gc.ts";
import { ProviderRequestContextController } from "../src/core/provider-request-context-controller.ts";

const userTurn = (text: string) => [{ role: "user" as const, content: text, timestamp: 100 }];
const result = { changed: true, headers: [] };

function planner(
	discoverTurnSkillHeaders: NonNullable<
		ConstructorParameters<typeof ProviderRequestContextController>[0]["discoverTurnSkillHeaders"]
	>,
) {
	const onSkillHeadersUpdated = vi.fn();
	return {
		controller: new ProviderRequestContextController({
			discoverTurnSkillHeaders,
			onSkillHeadersUpdated,
			applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
			applyPathAliases: (messages) => ({ messages }),
		}),
		onSkillHeadersUpdated,
	};
}

it("retries a cancelled discovery on the same turn and caches only success", async () => {
	let finish!: () => void;
	let markStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	const discover = vi
		.fn()
		.mockImplementationOnce(
			() =>
				new Promise<typeof result>((resolve) => {
					finish = () => resolve(result);
					markStarted();
				}),
		)
		.mockResolvedValue(result);
	const { controller } = planner(discover);
	const abort = new AbortController();
	const first = controller.plan(userTurn("first"), 0, abort.signal, {});
	await started;
	abort.abort();
	finish();
	await expect(first).rejects.toThrow();
	await controller.plan(userTurn("first"), 0, undefined, {});
	await controller.plan(userTurn("first"), 0, undefined, {});
	expect(discover).toHaveBeenCalledTimes(2);
});

it.each([
	["old", "new"],
	["same", "same"],
])("supersedes in-flight %s discovery with %s", async (oldTurn, newTurn) => {
	let finish!: () => void;
	let markStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	let oldSignal: AbortSignal | undefined;
	const discover = vi
		.fn()
		.mockImplementationOnce((_text: string, signal?: AbortSignal) => {
			oldSignal = signal;
			return new Promise<typeof result>((resolve) => {
				finish = () => resolve(result);
				markStarted();
			});
		})
		.mockResolvedValue(result);
	const { controller, onSkillHeadersUpdated } = planner(discover);
	const first = controller.plan(userTurn(oldTurn), 0, undefined, {});
	await started;
	await controller.plan(userTurn(newTurn), 0, undefined, {});
	expect(oldSignal?.aborted).toBe(true);
	finish();
	await expect(first).rejects.toThrow();
	await controller.plan(userTurn(newTurn), 0, undefined, {});
	expect(discover).toHaveBeenCalledTimes(2);
	expect(onSkillHeadersUpdated).toHaveBeenCalledTimes(1);
});

it("retries after discovery rejects and does not cache the failed key", async () => {
	const discover = vi.fn().mockRejectedValueOnce(new Error("discovery failed")).mockResolvedValue(result);
	const { controller } = planner(discover);
	await expect(controller.plan(userTurn("retry"), 0, undefined, {})).rejects.toThrow("discovery failed");
	await controller.plan(userTurn("retry"), 0, undefined, {});
	expect(discover).toHaveBeenCalledTimes(2);
});

it("does not let an older plan delayed before discovery replace a newer turn", async () => {
	let release!: () => void;
	const delayed = new Promise<undefined>((resolve) => {
		release = () => resolve(undefined);
	});
	const discover = vi.fn().mockResolvedValue(result);
	const previewReturnBrief = vi.fn().mockReturnValueOnce(delayed).mockResolvedValue(undefined);
	const controller = new ProviderRequestContextController({
		discoverTurnSkillHeaders: discover,
		previewReturnBrief,
		applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
		applyPathAliases: (messages) => ({ messages }),
	});
	const older = controller.plan(userTurn("old"), 0, undefined, {});
	await controller.plan(userTurn("new"), 0, undefined, {});
	release();
	await expect(older).rejects.toThrow();
	expect(discover).toHaveBeenCalledTimes(1);
	expect(discover.mock.calls[0]?.[0]).toBe("new");
});
