import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { ChatMesh } from "../src/core/chat/mesh.ts";
import { getChatPlatformInfo, openChatChannel, socketIdentity, unlinkIfSameSocket } from "../src/core/chat/platform.ts";
import { BROKER_PROBE_TIMEOUT_MS } from "../src/kernel/chat-constants.ts";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
function simulateWindows() {
	Object.defineProperty(process, "platform", { value: "win32" });
}
afterEach(() => {
	Object.defineProperty(process, "platform", platform);
	vi.useRealTimers();
});

it("derives one local pipe per Windows state root without exposing its directory name", () => {
	simulateWindows();
	const root = getChatPlatformInfo("D:/Owner/My Chat");
	expect(root.socketPath).toMatch(/^\\\\\.\\pipe\\pi-chat-[a-f0-9]{32}$/);
	expect(root.socketPath).toBe(getChatPlatformInfo("d:\\owner\\my chat\\.").socketPath);
	expect(root.socketPath).not.toBe(getChatPlatformInfo("C:/Owner/My Chat").socketPath);
	expect(socketIdentity(root.socketPath!)).toBeUndefined();
});

it("preserves the first message sent immediately after the two ends establish the pipe", async () => {
	simulateWindows();
	const [broker, client] = duplexPair();
	const received = Promise.withResolvers<string>();
	try {
		openChatChannel(broker, "broker", "same private state", () => {
			broker.setEncoding("utf8");
			broker.once("data", received.resolve);
		});
		openChatChannel(client, "client", "same private state", () => client.write("first message ✓"));
		await expect(received.promise).resolves.toBe("first message ✓");
	} finally {
		broker.destroy();
		client.destroy();
	}
});

it.each([
	["different private state", "client"],
	["same private state", "broker"],
] as const)("drops an incompatible pipe before either end receives application data (%s, %s)", async (secret, role) => {
	simulateWindows();
	const [broker, client] = duplexPair();
	const accepted = vi.fn();
	const closed = once(broker, "close");
	try {
		openChatChannel(broker, "broker", "same private state", accepted);
		openChatChannel(client, role, secret, accepted);
		await closed;
		expect(accepted).not.toHaveBeenCalled();
	} finally {
		broker.destroy();
		client.destroy();
	}
});

it("closes a silent pipe and never admits a connection with no private state", async () => {
	simulateWindows();
	vi.useFakeTimers();
	const accepted = vi.fn();
	const [broker, client] = duplexPair();
	openChatChannel(broker, "broker", "state", accepted);
	await vi.advanceTimersByTimeAsync(BROKER_PROBE_TIMEOUT_MS);
	expect(broker.destroyed).toBe(true);
	openChatChannel(client, "client", undefined, accepted);
	expect(client.destroyed).toBe(true);
	expect(accepted).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

it("leaves ordinary files at a former broker address intact", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-ipc-"));
	try {
		const path = join(root, "broker.sock");
		writeFileSync(path, "owner file");
		const identity = socketIdentity(path);
		expect(identity).toBeUndefined();
		unlinkIfSameSocket(path, identity);
		expect(readFileSync(path, "utf8")).toBe("owner file");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("elects a native local broker, rejoins after broker shutdown and delivers to the original session", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-ipc-"));
	const incoming = vi.fn(() => "received");
	const session = (id: string) =>
		new ChatMesh({
			stateRoot: root,
			self: { id, name: id, pcLabel: "fixture", persistent: false },
			onIncoming: incoming,
		});
	const a = session("one");
	const b = session("two");
	try {
		await a.start();
		await b.start();
		expect(a.brokerActive).toBe(true);
		expect(b.brokerActive).toBe(false);
		expect(b.knownPeers()).toContainEqual(expect.objectContaining({ id: "one", verified: true }));
		await a.stop();
		await vi.waitFor(() => expect(b.status().connected).toBe(false));
		await b.start();
		await a.start();
		expect(b.brokerActive).toBe(true);
		expect(a.knownPeers()).toContainEqual(expect.objectContaining({ id: "two", verified: true }));
		const result = await a.send(
			{ to: "two", message: "delivered once", expectReply: true, timeoutMs: 3000 },
			new Map(),
		);
		expect(result.targets).toEqual([expect.objectContaining({ target: "two", status: "received" })]);
		expect(incoming).toHaveBeenCalledOnce();
	} finally {
		await Promise.all([a.stop(), b.stop()]);
		rmSync(root, { recursive: true, force: true });
	}
});
