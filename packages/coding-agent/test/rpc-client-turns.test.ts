import { expect, it, vi } from "vitest";
import { RpcClient, type RpcEventListener } from "../src/modes/rpc/rpc-client.ts";

it("subscribes before sending, stops at agent_end and releases a refused prompt's collector", async () => {
	const client = new RpcClient();
	const listeners = new Set<RpcEventListener>();
	vi.spyOn(client, "onEvent").mockImplementation((listener) => {
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	});
	const dispatch: RpcEventListener = (event) => {
		for (const listener of [...listeners]) listener(event);
	};
	vi.spyOn(client, "prompt")
		.mockRejectedValueOnce(new Error("refused"))
		.mockImplementationOnce(async () => {
			dispatch({ type: "agent_start" });
			dispatch({ type: "agent_end", messages: [] });
			dispatch({ type: "agent_start" });
		});
	await expect(client.promptAndWait("first")).rejects.toThrow("refused");
	expect(listeners.size).toBe(0);
	const idle = client.waitForIdle();
	const events = await client.promptAndWait("second");
	await idle;
	expect(events.map((event) => event.type)).toEqual(["agent_start", "agent_end"]);
	expect(listeners.size).toBe(0);
});
