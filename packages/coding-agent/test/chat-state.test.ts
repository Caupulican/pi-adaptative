import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	appendChatAudit,
	chatBroadcastEnabled,
	createDefaultChatConfig,
	ensureChatStateDirs,
	getChatStatePaths,
	loadSessionCredential,
	readChatConfig,
	readChatIdentity,
	readChatPeers,
	readChatSessionSecret,
	saveChatSetup,
	writeChatState,
} from "../src/core/chat/state.ts";
import { currentSynchronousFileLockScope } from "../src/kernel/storage/atomic-file.ts";

const { assertPrivate, restrictPrivate, worker } = vi.hoisted(() => ({
	assertPrivate: vi.fn(),
	restrictPrivate: vi.fn(),
	worker: vi.fn(() => false),
}));
vi.mock("../src/core/util/windows-user-acl.ts", () => ({
	assertWindowsCurrentUserOnly: assertPrivate,
	restrictWindowsToCurrentUser: restrictPrivate,
}));
vi.mock("../src/kernel/boundary-ports.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/kernel/boundary-ports.ts")>()),
	isWorkerSession: worker,
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-chat-private-"));
	Object.defineProperty(process, "platform", { value: "win32" });
	assertPrivate.mockReset();
	restrictPrivate.mockReset();
	worker.mockReset().mockReturnValue(false);
});
afterEach(() => {
	Object.defineProperty(process, "platform", platform);
	rmSync(root, { recursive: true, force: true });
});

it("narrows only new Windows mesh children and retains the Unix socket and public state paths", () => {
	const paths = ensureChatStateDirs(root);
	expect(paths.localSessions).toBe(join(root, "sessions", "local", "windows"));
	expect(paths.socket).toBe(join(root, "sessions", "local", "broker.sock"));
	expect(paths.config).toBe(join(root, "config.json"));
	expect(paths.inbox).toBe(join(paths.localSessions, "inbox"));
	expect(restrictPrivate).toHaveBeenCalledExactlyOnceWith(paths.localSessions, true);
	Object.defineProperty(process, "platform", { value: "linux" });
	expect(getChatStatePaths(root).localSessions).toBe(join(root, "sessions", "local"));
	expect(getChatStatePaths(root).inbox).toBe(join(root, "inbox"));
});

it("refuses pre-existing broad directories without changing their ACL", () => {
	const directory = getChatStatePaths(root).localSessions;
	mkdirSync(directory, { recursive: true });
	assertPrivate.mockImplementation(() => {
		throw new Error("another principal");
	});
	expect(() => readChatSessionSecret(root)).toThrow("another principal");
	expect(restrictPrivate).not.toHaveBeenCalled();
});

it("rechecks secret and credential access on every read and preserves their stable values", () => {
	const paths = getChatStatePaths(root);
	const secret = readChatSessionSecret(root);
	const credential = loadSessionCredential(root, "owner-session");
	expect(secret).toMatch(/^[a-f0-9]{64}$/);
	expect(credential).toMatch(/^[a-f0-9]{64}$/);
	assertPrivate.mockClear();
	expect(readChatSessionSecret(root)).toBe(secret);
	expect(readChatSessionSecret(root)).toBe(secret);
	expect(assertPrivate.mock.calls.filter(([path]) => path === join(paths.localSessions, "session.key"))).toHaveLength(
		2,
	);
	assertPrivate.mockImplementation((path) => {
		if (String(path).endsWith(".key")) throw new Error("secret ACL changed");
	});
	expect(() => loadSessionCredential(root, "owner-session")).toThrow("secret ACL changed");
});

it("publishes config from private staging and keeps per-message audit work free of ACL commands", () => {
	const config = createDefaultChatConfig(new Date(0));
	writeChatState(root, "config", config);
	expect(readChatConfig(root)).toEqual(config);
	expect(restrictPrivate.mock.calls).toContainEqual([join(root, ".pi-chat-staging"), true]);
	expect(restrictPrivate.mock.calls.some(([path]) => path === root)).toBe(false);
	assertPrivate.mockClear();
	appendChatAudit(root, { type: "first" });
	appendChatAudit(root, { type: "second" });
	expect(assertPrivate).not.toHaveBeenCalled();
	expect(readFileSync(getChatStatePaths(root).audit, "utf8")).toContain('"type":"second"');
});

it("does not expose mesh secrets to worker-role processes", () => {
	worker.mockReturnValue(true);
	expect(readChatSessionSecret(root)).toBeUndefined();
	expect(loadSessionCredential(root, "worker")).toBeUndefined();
	expect(assertPrivate).not.toHaveBeenCalled();
	expect(restrictPrivate).not.toHaveBeenCalled();
});

it("holds initialization locks through private directory and key publication and reuses the winning key", () => {
	const directory = getChatStatePaths(root).localSessions;
	const key = join(directory, "session.key");
	restrictPrivate.mockImplementation((path) => {
		expect(currentSynchronousFileLockScope(path)).toBeDefined();
	});
	assertPrivate.mockImplementation((path) => {
		if (path === key) expect(currentSynchronousFileLockScope(key)).toBeDefined();
	});
	const first = readChatSessionSecret(root);
	expect(readChatSessionSecret(root)).toBe(first);
	expect(restrictPrivate).toHaveBeenCalledExactlyOnceWith(directory, true);
	expect(currentSynchronousFileLockScope(directory)).toBeUndefined();
	expect(currentSynchronousFileLockScope(key)).toBeUndefined();
});

it("recovers after failed access setup and refuses to replace interrupted private state", () => {
	const directory = getChatStatePaths(root).localSessions;
	restrictPrivate.mockImplementationOnce(() => {
		throw new Error("setup interrupted");
	});
	expect(() => ensureChatStateDirs(root)).toThrow("setup interrupted");
	expect(existsSync(directory)).toBe(false);
	ensureChatStateDirs(root);
	const key = join(directory, "session.key");
	writeFileSync(key, "partial");
	expect(() => readChatSessionSecret(root)).toThrow("incomplete or invalid private key");
	expect(readFileSync(key, "utf8")).toBe("partial");
});

it("preserves legacy metadata while reserving broadcast for a privately re-saved configuration", () => {
	const paths = getChatStatePaths(root);
	const config = { ...createDefaultChatConfig(new Date(0)), broadcastEnabled: true, extra: "retained" };
	const identity = {
		id: "old",
		name: "local",
		pcLabel: "desk",
		storage: "filesystem-fallback",
		createdAt: config.createdAt,
	};
	const peer = { id: "stored", name: "known", scope: "local", address: "local://stored" };
	writeFileSync(paths.config, JSON.stringify(config));
	writeFileSync(paths.identity, JSON.stringify(identity));
	const directory = { peers: [{ ...peer, verified: true }], externalMetadata: "preserved" };
	writeFileSync(paths.peers, JSON.stringify(directory));
	assertPrivate.mockImplementation((path) => {
		if ([paths.config, paths.identity, paths.peers].includes(path)) throw new Error("inherited permissions");
	});
	expect(readChatIdentity(root)).toEqual(identity);
	expect(readChatPeers(root)).toEqual([peer]);
	expect(readChatConfig(root)).toEqual(config);
	expect(chatBroadcastEnabled(root)).toBe(false);
	assertPrivate.mockReset();
	const create = vi.fn();
	expect(saveChatSetup(root, readChatConfig(root)!, create)).toEqual(identity);
	expect(create).not.toHaveBeenCalled();
	expect(JSON.parse(readFileSync(paths.peers, "utf8"))).toEqual(directory);
	for (const path of [paths.identity, paths.peers, paths.config]) expect(assertPrivate).toHaveBeenCalledWith(path);
	expect(chatBroadcastEnabled(root)).toBe(true);
	expect(readChatConfig(root)).toEqual(config);
});

it("prunes credentials older than 30 days even below the cap and refreshes mtime on valid reads", () => {
	const paths = getChatStatePaths(root);
	const stale = loadSessionCredential(root, "stale-session");
	const active = loadSessionCredential(root, "active-session");
	expect(stale).toMatch(/^[a-f0-9]{64}$/);
	expect(active).toMatch(/^[a-f0-9]{64}$/);

	const files = readdirSync(paths.credentials)
		.filter((name) => name.endsWith(".key"))
		.map((name) => join(paths.credentials, name));
	expect(files).toHaveLength(2);
	const thirtyOneDaysAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
	for (const file of files) utimesSync(file, thirtyOneDaysAgo, thirtyOneDaysAgo);

	// Reading the active credential refreshes its mtime so it survives pruning.
	expect(loadSessionCredential(root, "active-session")).toBe(active);
	const refreshedFiles = files.filter((file) => Date.now() - statSync(file).mtimeMs < 60_000);
	expect(refreshedFiles).toHaveLength(1);

	// Creating a new credential prunes the stale one even though count << MAX_CREDENTIAL_FILES.
	expect(loadSessionCredential(root, "fresh-session")).toMatch(/^[a-f0-9]{64}$/);
	const remaining = readdirSync(paths.credentials).filter((name) => name.endsWith(".key"));
	expect(remaining).toHaveLength(2);
	expect(existsSync(refreshedFiles[0])).toBe(true);
});
