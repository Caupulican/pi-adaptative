import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { RpcClient, type RpcEventListener } from "../src/modes/rpc/rpc-client.ts";

const { spawn, terminate } = vi.hoisted(() => ({ spawn: vi.fn(), terminate: vi.fn() }));
vi.mock("node:child_process", async (load) => ({
	...(await load<typeof import("node:child_process")>()),
	spawn,
}));
vi.mock("../src/utils/child-process.ts", async (load) => ({
	...(await load<typeof import("../src/utils/child-process.ts")>()),
	waitForChildProcessWithTermination: terminate,
}));

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	spawn.mockReset();
	terminate.mockReset();
});

function childFixture() {
	return Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		exitCode: null,
		signalCode: null,
	}) as unknown as ChildProcess & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough };
}

it("keeps timed-out, unknown and unaddressed replies out of the event channel", async () => {
	const child = childFixture();
	spawn.mockReturnValue(child);
	terminate.mockResolvedValue({ code: null, reason: "aborted" });
	const client = new RpcClient();
	await client.start();
	const events = vi.fn();
	client.onEvent(events);
	vi.useFakeTimers();
	try {
		const timedOut = client.getState();
		const timeout = expect(timedOut).rejects.toThrow("Timeout waiting for response to get_state");
		const expired = JSON.parse(child.stdin.read().toString());
		await vi.advanceTimersByTimeAsync(30_000);
		await timeout;
		const state = client.getState();
		const current = JSON.parse(child.stdin.read().toString());
		for (const id of [expired.id, "unknown", undefined]) {
			child.stdout.write(`${JSON.stringify({ type: "response", id, command: "get_state", success: true })}\n`);
		}
		expect(events).not.toHaveBeenCalled();
		child.stdout.write(
			`${JSON.stringify({ type: "response", id: current.id, command: "get_state", success: true, data: { isStreaming: false } })}\n`,
		);
		await expect(state).resolves.toEqual({ isStreaming: false });
		child.stdout.write(`${JSON.stringify({ type: "agent_start" })}\n`);
		expect(events).toHaveBeenCalledExactlyOnceWith({ type: "agent_start" });
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		await client.stop();
	}
});

it("settles pending work once and refuses new work while a shared stop is in progress", async () => {
	const child = childFixture();
	spawn.mockReturnValue(child);
	const stopped = Promise.withResolvers<void>();
	terminate.mockReturnValue(stopped.promise);
	const client = new RpcClient();
	await client.start();
	const request = expect(client.getState()).rejects.toThrow("RPC client stopped");
	const turn = expect(client.collectEvents()).rejects.toThrow("RPC client stopped");
	const first = client.stop();
	const second = client.stop();
	await request;
	await turn;
	await expect(client.getState()).rejects.toThrow("RPC client stopped");
	await expect(client.collectEvents()).rejects.toThrow("RPC client stopped");
	expect(terminate).toHaveBeenCalledExactlyOnceWith(child, {
		signal: expect.any(AbortSignal),
		killGraceMs: 1_000,
	});
	stopped.resolve();
	await Promise.all([first, second]);
});

it("rejects a superseded start even after the next process has started", async () => {
	spawn.mockReturnValueOnce(childFixture()).mockReturnValueOnce(childFixture());
	terminate.mockResolvedValue({ code: null, reason: "aborted" });
	const client = new RpcClient();
	const superseded = expect(client.start()).rejects.toThrow("RPC client stopped");
	await client.stop();
	await Promise.all([superseded, client.start()]);
	await client.stop();
	expect(terminate).toHaveBeenCalledTimes(2);
});

it("keeps old process output out of a restarted client and resets its diagnostics", async () => {
	const first = childFixture();
	const second = childFixture();
	spawn.mockReturnValueOnce(first).mockReturnValueOnce(second);
	terminate.mockResolvedValue({ code: null, reason: "aborted" });
	vi.spyOn(process.stderr, "write").mockReturnValue(true);
	const client = new RpcClient();
	const events = vi.fn();
	client.onEvent(events);
	await client.start();
	first.stderr.write("old diagnostics");
	expect(client.getStderr()).toBe("old diagnostics");
	await client.stop();
	await client.start();
	try {
		first.stderr.write("late diagnostics");
		first.stdout.write(`${JSON.stringify({ type: "agent_end", messages: [] })}\n`);
		first.emit("exit", 1, null);
		expect(client.getStderr()).toBe("");
		expect(events).not.toHaveBeenCalled();
		second.stderr.write("current diagnostics");
		second.stdout.write(`${JSON.stringify({ type: "agent_start" })}\n`);
		expect(client.getStderr()).toBe("current diagnostics");
		expect(events).toHaveBeenCalledExactlyOnceWith({ type: "agent_start" });
	} finally {
		await client.stop();
	}
});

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
