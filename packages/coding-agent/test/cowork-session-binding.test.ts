import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoworkBridge, coworkSocketPath, sendCoworkVerdict } from "../src/core/cowork/bridge.ts";
import { ManagedWindowManager } from "../src/core/cowork/managed-window-manager.ts";
import { CoworkReviewState, normalizeCoworkRelPath } from "../src/core/cowork/review-state.ts";
import { SessionCoworkBinding } from "../src/core/cowork/session-binding.ts";
import { coworkReviewFile, ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";
import type { AgentSessionConfig } from "../src/index.ts";
import type {
	CoworkSettings,
	CoworkVerdictEvent,
	ManagedWindowHandle,
	ManagedWindowSpec,
	SessionCoworkFactoryHooks,
} from "../src/kernel/cowork-contracts.ts";
import { type CommandExtrasHost, runCoworkSlashCommand } from "../src/modes/interactive/command-extras.ts";
import { handleCoworkCommand } from "../src/modes/interactive/cowork-commands.ts";
import type { BoundedCommandRunner } from "../src/utils/child-process.ts";

function makeTempDir(): string {
	return mkdtempSync(join(tmpdir(), "pi-cw-"));
}

async function expectBridgeListening(socketPath: string, listening: boolean): Promise<void> {
	const reply = await sendCoworkVerdict({ socketPath, token: "unknown", verdict: "pause", repoRoot: tmpdir() });
	expect(reply.ok).toBe(false);
	expect(reply.error).toMatch(listening ? /Unauthorized cowork token/ : /Cowork bridge error/);
}

function makeBinding(
	agentDir: string,
	cwd: string,
	settings: CoworkSettings,
	overrides?: Pick<SessionCoworkFactoryHooks, "getSessionId" | "getReviewHome"> & {
		sessionId?: string;
		interactiveTty?: boolean;
		onOwnerSteer?: (text: string, event: CoworkVerdictEvent) => void;
		onOwnerFollowUp?: (text: string, event: CoworkVerdictEvent) => void;
		onWarning?: (message: string) => void;
	},
): SessionCoworkBinding {
	return new SessionCoworkBinding({
		sessionId: overrides?.sessionId ?? "sess-cowork-1",
		getSessionId: overrides?.getSessionId,
		getReviewHome: overrides?.getReviewHome,
		agentDir,
		getCwd: () => cwd,
		getSettings: () => settings,
		interactiveTty: overrides?.interactiveTty,
		onOwnerSteer: overrides?.onOwnerSteer ?? (() => {}),
		onOwnerFollowUp: overrides?.onOwnerFollowUp ?? (() => {}),
		onWarning: overrides?.onWarning,
	});
}

describe("CoworkReviewState", () => {
	it("normalizes repo-relative paths and rejects traversal or absolute paths", () => {
		expect(normalizeCoworkRelPath("src\\core\\a.ts")).toBe("src/core/a.ts");
		expect(normalizeCoworkRelPath("./src/a.ts")).toBe("src/a.ts");
		expect(normalizeCoworkRelPath("../escape.ts")).toBeUndefined();
		expect(normalizeCoworkRelPath("/abs/path.ts")).toBeUndefined();
		expect(normalizeCoworkRelPath("C:\\repo\\a.ts")).toBeUndefined();
		expect(normalizeCoworkRelPath("src/\0bad.ts")).toBeUndefined();
		expect(normalizeCoworkRelPath("")).toBeUndefined();
	});

	it("tracks block -> isCompletionBlocked -> accept -> accept_all transitions and stale auto-clear", () => {
		const state = new CoworkReviewState();
		const repoA = resolve("/tmp/repo-a");
		const repoB = resolve("/tmp/repo-b");
		const hashes = new Map<string, string>([
			[`${repoA}::src/a.ts`, "hash-a1"],
			[`${repoA}::src/b.ts`, "hash-b1"],
			[`${repoB}::src/c.ts`, "hash-c1"],
		]);
		const getHash = (root: string, file: string) => hashes.get(`${resolve(root)}::${file}`);

		const blockedA = state.applyVerdict({
			verdict: "block",
			repoRoot: repoA,
			file: "src/a.ts",
			diffHash: "hash-a1",
			reason: "Needs guard",
			at: 1,
		});
		expect(blockedA.blockedFile).toBe("src/a.ts");
		expect(state.isCompletionBlocked(repoA, () => undefined)).toHaveLength(1);
		expect(state.isCompletionBlocked(repoA, getHash)).toEqual([
			expect.objectContaining({ repoRoot: repoA, file: "src/a.ts", diffHash: "hash-a1", reason: "Needs guard" }),
		]);

		// Accepting src/a.ts clears its block and records the accepted diff hash.
		const acceptedA = state.applyVerdict({
			verdict: "accept",
			repoRoot: repoA,
			file: "src/a.ts",
			diffHash: "hash-a1",
			at: 2,
		});
		expect(acceptedA.acceptedFiles).toEqual(["src/a.ts"]);
		expect(acceptedA.clearedBlocks).toEqual(["src/a.ts"]);
		expect(state.getAcceptedHash(repoA, "src/a.ts")).toBe("hash-a1");
		expect(state.isCompletionBlocked(repoA, getHash)).toEqual([]);

		// Block multiple files across two repos; accept_all on repoA clears only repoA.
		state.applyVerdict({
			verdict: "block",
			repoRoot: repoA,
			file: "src/a.ts",
			diffHash: "hash-a1",
			reason: "Re-block a",
			at: 3,
		});
		state.applyVerdict({
			verdict: "block",
			repoRoot: repoA,
			file: "src/b.ts",
			diffHash: "hash-b1",
			reason: "Block b",
			at: 4,
		});
		state.applyVerdict({
			verdict: "block",
			repoRoot: repoB,
			file: "src/c.ts",
			diffHash: "hash-c1",
			reason: "Block c",
			at: 5,
		});
		expect(state.isCompletionBlocked(repoA, getHash)).toHaveLength(2);
		expect(state.isCompletionBlocked(repoB, getHash)).toHaveLength(1);

		const acceptedAll = state.applyVerdict({ verdict: "accept_all", repoRoot: repoA, at: 6 });
		expect(acceptedAll.clearedBlocks.sort()).toEqual(["src/a.ts", "src/b.ts"]);
		expect(state.isCompletionBlocked(repoA, getHash)).toEqual([]);
		expect(state.isCompletionBlocked(repoB, getHash)).toHaveLength(1);

		// A changed diff hash auto-clears the remaining stale block on repoB.
		hashes.set(`${repoB}::src/c.ts`, "hash-c2");
		expect(state.isCompletionBlocked(repoB, getHash)).toEqual([]);
		expect(state.snapshot().blockedFiles).toEqual([]);
	});

	it("toggles coworkHold on pause and resume verdicts", () => {
		const state = new CoworkReviewState();
		const repo = resolve("/tmp/repo-hold");

		expect(state.isHeld()).toBe(false);
		expect(state.getHoldReason()).toBeUndefined();

		const paused = state.applyVerdict({
			verdict: "pause",
			repoRoot: repo,
			reason: "Inspecting diff",
			at: 10,
		});
		expect(paused.coworkHold).toBe(true);
		expect(paused.holdReason).toBe("Inspecting diff");
		expect(state.isHeld()).toBe(true);
		expect(state.snapshot()).toMatchObject({ coworkHold: true, holdReason: "Inspecting diff" });

		const resumed = state.applyVerdict({ verdict: "resume", repoRoot: repo, at: 11 });
		expect(resumed.coworkHold).toBe(false);
		expect(resumed.holdReason).toBeUndefined();
		expect(state.isHeld()).toBe(false);
		expect(state.getHoldReason()).toBeUndefined();
	});
});

describe("SessionCoworkBinding lifecycle and auto-open", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
	});

	it("starts and disposes the local bridge cleanly in a temp agentDir", async () => {
		const agentDir = makeTempDir();
		tempDirs.push(agentDir);
		const repoDir = makeTempDir();
		tempDirs.push(repoDir);
		const sessionId = "sess-life-1";
		const sockPath = coworkSocketPath(agentDir, sessionId);
		const binding = makeBinding(agentDir, repoDir, { autoMode: "manual", keepOpenOnExit: false }, { sessionId });

		await binding.ensureStarted();
		await expectBridgeListening(sockPath, true);
		expect(binding.getWindowManager()).toBeDefined();

		// Idempotent start keeps the same socket intact.
		await binding.ensureStarted();
		await expectBridgeListening(sockPath, true);

		await binding.dispose();
		await expectBridgeListening(sockPath, false);
		expect(binding.getWindowManager()).toBeUndefined();
	});

	it("seals a binding even when disposal races bridge startup", async () => {
		const dir = makeTempDir();
		tempDirs.push(dir);
		const binding = makeBinding(dir, dir, { autoMode: "manual" });
		await Promise.all([binding.ensureStarted(), binding.dispose()]);
		await binding.ensureStarted();
		expect(binding.getWindowManager()).toBeUndefined();
		await expectBridgeListening(coworkSocketPath(dir, "sess-cowork-1"), false);
	});

	it("lets owners inspect, accept and close without starting a window or bridge", async () => {
		const dir = makeTempDir();
		tempDirs.push(dir);
		const binding = makeBinding(dir, dir, { autoMode: "off" });
		const host = {
			session: { cowork: binding },
			sessionManager: { getCwd: () => dir },
			settingsManager: {},
		} as unknown as CommandExtrasHost;
		const status = vi.fn();
		const start = vi.spyOn(binding, "ensureStarted");
		try {
			binding.handleVerdict({ verdict: "block", repoRoot: dir, file: "a.ts", diffHash: "h1", at: 1 });
			await runCoworkSlashCommand(host, "status", status);
			expect(status).toHaveBeenCalledWith(expect.stringContaining("Active blocks: 1"));
			await runCoworkSlashCommand(host, "accept", status);
			await runCoworkSlashCommand(host, "close", status);
			expect(binding.reviewState.snapshot().blockedFiles).toEqual([]);
			expect(start).not.toHaveBeenCalled();
		} finally {
			await binding.dispose();
		}
	});

	it("keeps the public SDK factory compatible with an opaque window manager and no verdict callback", async () => {
		const dir = makeTempDir();
		tempDirs.push(dir);
		const reviewState = new CoworkReviewState();
		const manager = {
			open: vi.fn(async () => ({ backend: "tmux", tmuxTarget: "%5" })),
			closeAll: vi.fn(async () => {}),
			status: () => ({ windows: [], activeCount: 0 }),
		};
		const ensureStarted = vi.fn(async () => {});
		const getWindowManager = vi.fn<() => unknown>(() => manager);
		const createCowork: NonNullable<AgentSessionConfig["createCowork"]> = () => ({
			reviewState,
			ensureStarted,
			getWindowManager,
			notifyCodeModified: () => {},
			activeBlocks: () => reviewState.snapshot().blockedFiles,
			createToolDefinition: () => undefined,
			dispose: async () => {},
		});
		const binding = createCowork({
			sessionId: "legacy",
			agentDir: dir,
			getCwd: () => dir,
			getSettings: () => ({ autoMode: "manual" }),
			onOwnerSteer: () => {},
			onOwnerFollowUp: () => {},
		});
		const host = {
			session: { cowork: binding },
			sessionManager: { getCwd: () => dir },
			settingsManager: { getCoworkSettings: () => ({ autoMode: "manual" }) },
		} as unknown as CommandExtrasHost;
		const status = vi.fn();
		await runCoworkSlashCommand(host, "open", status);
		expect(binding.ensureStarted).toHaveBeenCalledBefore(getWindowManager);
		expect(binding.getWindowManager()).toBe(manager);
		expect(manager.open).toHaveBeenCalledWith(expect.objectContaining({ repoOrWorktreePath: dir }));
		await runCoworkSlashCommand(host, "close", status);
		expect(manager.closeAll).toHaveBeenCalledOnce();
		getWindowManager.mockReturnValue({ open: manager.open });
		reviewState.applyVerdict({ verdict: "block", repoRoot: dir, file: "a.ts", diffHash: "h1", at: 1 });
		reviewState.applyVerdict({ verdict: "pause", repoRoot: dir, at: 2 });
		await runCoworkSlashCommand(host, "status", status);
		expect(status).toHaveBeenCalledWith(expect.stringContaining("Managed windows: unavailable"));
		await runCoworkSlashCommand(host, "open", status);
		expect(manager.open).toHaveBeenCalledOnce();
		await runCoworkSlashCommand(host, "accept", status);
		expect(binding.activeBlocks()).toEqual([]);
		await runCoworkSlashCommand(host, "clear-blocks", status);
		expect(reviewState.isHeld()).toBe(true);
	});

	it("does not displace a live bridge during simultaneous starts or unlink a foreign file", async () => {
		const agentDir = makeTempDir();
		tempDirs.push(agentDir);
		const options = { agentDir, sessionId: "competing-bridges", onVerdict: () => {} };
		const starts = await Promise.allSettled([CoworkBridge.start(options), CoworkBridge.start(options)]);
		const live = starts.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
		try {
			expect(live).toHaveLength(1);
			const bridge = live[0]!;
			await expect(CoworkBridge.start(options)).rejects.toThrow(/in use|unavailable/);
			expect(
				await sendCoworkVerdict({
					socketPath: bridge.socketPath,
					token: bridge.token,
					repoRoot: agentDir,
					verdict: "pause",
				}),
			).toMatchObject({ ok: true });
			const socketPath = join(agentDir, "foreign.sock");
			writeFileSync(socketPath, "unchanged");
			await expect(CoworkBridge.start({ ...options, socketPath })).rejects.toThrow();
			expect(readFileSync(socketPath, "utf8")).toBe("unchanged");
		} finally {
			await Promise.all(live.map((bridge) => bridge.close()));
		}
	});

	it("keeps a prepared overlay out of live windows and preserves unrelated files on cleanup", async () => {
		const dir = makeTempDir();
		tempDirs.push(dir);
		const binding = makeBinding(dir, dir, { autoMode: "manual", preferredBackend: "overlay" });
		await binding.ensureStarted();
		const manager = binding.getWindowManager()!;
		const spec = { kind: "diff", repoOrWorktreePath: dir } as const;
		let overlayPath: string;
		try {
			const handle = await manager.open(spec);
			overlayPath = handle.overlayPath!;
			expect(handle).toMatchObject({ owned: false, configurationOnly: true });
			expect(manager.status().activeCount).toBe(0);
			expect(await manager.focus("diff", dir)).toBe(false);
			const showStatus = vi.fn();
			await handleCoworkCommand(
				{ cwd: dir, cowork: { windowManager: manager, reviewState: binding.reviewState }, showStatus },
				"/cowork open",
			);
			expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("No pane opened"));
			const sibling = join(dirname(overlayPath), "unrelated.txt");
			writeFileSync(sibling, "preserved");
			await manager.closeAll();
			expect(existsSync(overlayPath)).toBe(false);
			expect(existsSync(sibling)).toBe(true);
		} finally {
			await binding.dispose();
		}
		await expect(manager.open(spec)).rejects.toThrow(/disposed/);
		writeFileSync(overlayPath, "successor");
		await manager.closeAll();
		expect(readFileSync(overlayPath, "utf8")).toBe("successor");
	});

	it("serializes concurrent opens and closeAll without leaving a preview server behind", async () => {
		const agentDir = makeTempDir();
		tempDirs.push(agentDir);
		const sessionId = "preview";
		const bridge = await CoworkBridge.start({ agentDir, sessionId, onVerdict: () => {} });
		const openBrowser = vi.fn(async () => true);
		const manager = new ManagedWindowManager({ agentDir, sessionId, bridge, openBrowser });
		const spec = { kind: "preview", repoOrWorktreePath: agentDir } as const;
		try {
			const [first, second] = await Promise.all([manager.open(spec), manager.open(spec), manager.closeAll()]);
			expect(first.id).toBe(second.id);
			expect(openBrowser).toHaveBeenCalledTimes(1);
			expect(manager.status().activeCount).toBe(0);
		} finally {
			await manager.dispose();
			await bridge.close();
		}
	});

	it("keeps an admitted Herdr subscription live and never replays a timed-out creation", async () => {
		const agentDir = makeTempDir();
		tempDirs.push(agentDir);
		const sessionId = "herdr-review";
		const bridge = await CoworkBridge.start({ agentDir, sessionId, onVerdict: () => {} });
		writeFileSync(join(agentDir, "lazygit"), "");
		const pane = { pane_id: "child", terminal_id: "terminal", tab_id: "tab", workspace_id: "workspace" };
		const caller = { paneId: "caller", tabId: "tab", workspaceId: "workspace", socketPath: join(agentDir, "herdr") };
		const run = vi.fn<BoundedCommandRunner>(async () => ({
			reason: "exited" as const,
			code: 0,
			stdout: JSON.stringify({ result: { pane } }),
			stderr: "",
		}));
		let emit: (event: unknown) => void = () => {};
		const observers: AbortSignal[] = [];
		const disconnect = vi.fn();
		const manager = new ManagedWindowManager({
			agentDir,
			sessionId,
			bridge,
			env: { PATH: agentDir, HERDR_ENV: "1" },
			detectHerdr: async () => ({ status: "owned", caller }),
			connectHerdr: async (_path, signal) => {
				observers.push(signal);
				return {
					onEvent: (listener) => {
						emit = listener;
						return () => {};
					},
					request: async () => ({ pane }),
					close: disconnect,
				};
			},
			run,
		});
		const spec = { kind: "diff", repoOrWorktreePath: agentDir } as const;
		try {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
				const controller = new AbortController();
				setTimeout(() => controller.abort(), ms);
				return controller.signal;
			});
			expect(await manager.open(spec)).toMatchObject({ paneId: "child", terminalId: "terminal" });
			vi.advanceTimersByTime(6000);
			expect(observers[0]?.aborted).toBe(false);
			emit({ event: "pane_closed", data: { pane_id: "child" } });
			expect(manager.status().activeCount).toBe(0);
			expect(disconnect).toHaveBeenCalledOnce();
			vi.useRealTimers();
			run.mockClear();
			run.mockResolvedValueOnce({ reason: "timeout", code: null, stdout: "", stderr: "" });
			await expect(manager.open(spec)).rejects.toThrow(/not confirmed/);
			expect(run).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
			await manager.dispose();
			await bridge.close();
		}
	});

	it("recovers holds and blocks only for the active durable session and rejects stale automatic clearance", () => {
		const dir = makeTempDir();
		tempDirs.push(dir);
		const home = ownerOrchestrationHome(dir);
		let sessionId = "session-a";
		const resume = () =>
			makeBinding(
				dir,
				dir,
				{ autoMode: "off" },
				{
					getSessionId: () => sessionId,
					getReviewHome: () => home,
				},
			);
		const first = resume();
		const block = { verdict: "block", repoRoot: dir, file: "a.ts", diffHash: "h1", at: 1 } as const;
		first.handleVerdict(block);
		first.handleVerdict({ verdict: "pause", repoRoot: dir, reason: "Inspecting", at: 2 });
		sessionId = "session-b";
		expect(first.reviewState.snapshot()).toMatchObject({ blockedFiles: [], coworkHold: false });
		sessionId = "session-a";
		const reopened = resume();
		expect(reopened.reviewState.getHoldReason()).toBe("Inspecting");
		expect(reopened.reviewState.isCompletionBlocked(dir, () => undefined)).toHaveLength(1);
		expect(() =>
			reopened.reviewState.isCompletionBlocked(dir, () => {
				first.handleVerdict({ ...block, diffHash: "h2", at: 3 });
				return "h2";
			}),
		).toThrow(/changed/);
		expect(reopened.reviewState.isCompletionBlocked(dir, () => "h2")).toHaveLength(1);
		expect(reopened.reviewState.isCompletionBlocked(dir, () => "h3")).toEqual([]);
		reopened.handleVerdict({ verdict: "resume", repoRoot: dir, at: 4 });
		expect(resume().reviewState.snapshot()).toMatchObject({ blockedFiles: [], coworkHold: false });
		writeFileSync(
			coworkReviewFile(home, sessionId),
			JSON.stringify({ version: 1, sessionId: "session-b", blockedFiles: [] }),
		);
		expect(() => first.reviewState.isHeld()).toThrow(/Invalid cowork review state/);
	});

	it("routes authenticated verdicts over CoworkBridge and cleans up socket on close", async () => {
		const agentDir = makeTempDir();
		tempDirs.push(agentDir);
		const repoDir = makeTempDir();
		tempDirs.push(repoDir);
		const state = new CoworkReviewState();
		const bridge = await CoworkBridge.start({
			agentDir,
			sessionId: "sess-bridge-1",
			isHeld: () => state.isHeld(),
			onVerdict: (event) => state.applyVerdict(event),
		});
		try {
			await expectBridgeListening(bridge.socketPath, true);
			const badReply = await sendCoworkVerdict({
				socketPath: bridge.socketPath,
				token: "wrong-token",
				verdict: "pause",
				repoRoot: repoDir,
			});
			expect(badReply.ok).toBe(false);
			expect(state.isHeld()).toBe(false);

			const pauseReply = await sendCoworkVerdict({
				socketPath: bridge.socketPath,
				token: bridge.token,
				verdict: "pause",
				repoRoot: repoDir,
				toggleHold: true,
			});
			expect(pauseReply).toMatchObject({ ok: true, outcome: { verdict: "pause", coworkHold: true } });
			expect(state.isHeld()).toBe(true);

			const resumeReply = await sendCoworkVerdict({
				socketPath: bridge.socketPath,
				token: bridge.token,
				verdict: "pause",
				repoRoot: repoDir,
				toggleHold: true,
			});
			expect(resumeReply).toMatchObject({ ok: true, outcome: { verdict: "resume", coworkHold: false } });
			expect(state.isHeld()).toBe(false);
		} finally {
			await bridge.close();
		}
		await expectBridgeListening(bridge.socketPath, false);
	});

	it("routes handleVerdict events to owner steer and follow-up callbacks", () => {
		const agentDir = makeTempDir();
		tempDirs.push(agentDir);
		const repoDir = makeTempDir();
		tempDirs.push(repoDir);
		const steers: string[] = [];
		const followUps: string[] = [];
		const binding = makeBinding(
			agentDir,
			repoDir,
			{ autoMode: "off" },
			{
				onOwnerSteer: (text) => steers.push(text),
				onOwnerFollowUp: (text) => followUps.push(text),
			},
		);

		binding.handleVerdict({
			verdict: "block",
			repoRoot: repoDir,
			file: "src/index.ts",
			diffHash: "h1",
			reason: "Missing check",
			at: 1,
		});
		binding.handleVerdict({
			verdict: "comment",
			repoRoot: repoDir,
			file: "src/index.ts",
			note: "Check edge case",
			at: 2,
		});
		binding.handleVerdict({ verdict: "accept", repoRoot: repoDir, file: "src/index.ts", diffHash: "h1", at: 3 });
		binding.handleVerdict({ verdict: "accept_all", repoRoot: repoDir, at: 4 });
		binding.handleVerdict({ verdict: "pause", repoRoot: repoDir, reason: "Checking diffs", at: 5 });
		binding.handleVerdict({ verdict: "resume", repoRoot: repoDir, note: "Looks good", at: 6 });

		expect(steers).toHaveLength(3);
		expect(steers[0]).toContain("[cowork block]");
		expect(steers[0]).toContain("Missing check");
		expect(steers[1]).toContain("[cowork comment]");
		expect(steers[2]).toContain("[cowork pause]");
		expect(steers[2]).toContain("Checking diffs");
		expect(followUps).toHaveLength(3);
		expect(followUps[0]).toContain("[cowork accepted]");
		expect(followUps[1]).toContain("[cowork accepted]");
		expect(followUps[2]).toContain("[cowork resume]");
		expect(followUps[2]).toContain("Looks good");
	});

	it("keeps block verdicts without explicit diffHash active until accepted or diff changes", () => {
		const readDiff = vi.fn(() => undefined);
		const state = new CoworkReviewState(undefined, readDiff);
		const repo = makeTempDir();
		tempDirs.push(repo);
		state.applyVerdict({
			verdict: "block",
			repoRoot: repo,
			file: "src/unhashed.ts",
			reason: "Needs review",
			at: 20,
		});
		expect(readDiff).toHaveBeenCalledWith(repo, "src/unhashed.ts");
		// An unavailable baseline must remain blocked until a change is observable or explicitly accepted.
		expect(state.isCompletionBlocked(repo, () => undefined)).toHaveLength(1);
		expect(state.isCompletionBlocked(repo, () => "first-readable")).toMatchObject([{ diffHash: "first-readable" }]);
		expect(state.isCompletionBlocked(repo, () => undefined)).toHaveLength(1);
		// Accepting clears the block.
		state.applyVerdict({ verdict: "accept", repoRoot: repo, file: "src/unhashed.ts", at: 21 });
		expect(state.isCompletionBlocked(repo, () => undefined)).toEqual([]);
	});

	it("gates auto-spawn on interactive TTY", async () => {
		const agentDir = makeTempDir();
		tempDirs.push(agentDir);
		const repo = makeTempDir();
		tempDirs.push(repo);
		const openSpy = vi.spyOn(ManagedWindowManager.prototype, "open").mockResolvedValue({
			id: "cw-tty",
			kind: "diff",
			backend: "overlay",
			repoOrWorktreePath: resolve(repo),
			title: "Pi Diff Cowork",
			owned: true,
			openedAt: Date.now(),
		});
		const nonTty = makeBinding(
			agentDir,
			repo,
			{ autoMode: "auto", preferredBackend: "overlay" },
			{ sessionId: "sess-nontty", interactiveTty: false },
		);
		nonTty.notifyCodeModified(repo);
		await new Promise<void>((r) => setImmediate(r));
		expect(openSpy).not.toHaveBeenCalled();
		expect(nonTty.getWindowManager()).toBeUndefined();
		await expectBridgeListening(coworkSocketPath(agentDir, "sess-nontty"), false);
		await nonTty.dispose();
	});

	it("stays silent in off mode and opens at most once per repo in auto mode without spawning external tools", async () => {
		const agentDir = makeTempDir();
		tempDirs.push(agentDir);
		const repoA = makeTempDir();
		tempDirs.push(repoA);
		const repoB = makeTempDir();
		tempDirs.push(repoB);

		const openCalls: ManagedWindowSpec[] = [];
		let notifyOpen: (() => void) | undefined;
		const waitForOpen = () =>
			new Promise<void>((resolveOpen) => {
				notifyOpen = resolveOpen;
			});
		const openSpy = vi.spyOn(ManagedWindowManager.prototype, "open").mockImplementation((spec) => {
			openCalls.push(spec);
			const handle: ManagedWindowHandle = {
				id: `cw-mock-${openCalls.length}`,
				kind: spec.kind,
				backend: "overlay",
				repoOrWorktreePath: resolve(spec.repoOrWorktreePath),
				title: "Pi Diff Cowork",
				owned: true,
				openedAt: Date.now(),
			};
			notifyOpen?.();
			notifyOpen = undefined;
			return Promise.resolve(handle);
		});

		const offBinding = makeBinding(agentDir, repoA, { autoMode: "off" }, { sessionId: "sess-off" });
		offBinding.notifyCodeModified(repoA);
		await new Promise<void>((r) => setImmediate(r));
		expect(openSpy).not.toHaveBeenCalled();
		expect(offBinding.getWindowManager()).toBeUndefined();
		await expectBridgeListening(coworkSocketPath(agentDir, "sess-off"), false);
		await offBinding.dispose();

		const autoBinding = makeBinding(
			agentDir,
			repoA,
			{ autoMode: "auto", preferredBackend: "overlay" },
			{ sessionId: "sess-auto", interactiveTty: true },
		);
		try {
			const openedA = waitForOpen();
			autoBinding.notifyCodeModified(repoA);
			autoBinding.notifyCodeModified(join(repoA, "."));
			await openedA;
			await new Promise<void>((r) => setImmediate(r));
			expect(openCalls).toEqual([{ kind: "diff", repoOrWorktreePath: resolve(repoA) }]);

			// A distinct repository opens once for itself.
			const openedB = waitForOpen();
			autoBinding.notifyCodeModified(repoB);
			autoBinding.notifyCodeModified(repoB);
			await openedB;
			await new Promise<void>((r) => setImmediate(r));
			expect(openCalls).toEqual([
				{ kind: "diff", repoOrWorktreePath: resolve(repoA) },
				{ kind: "diff", repoOrWorktreePath: resolve(repoB) },
			]);
		} finally {
			await autoBinding.dispose();
		}
		await expectBridgeListening(coworkSocketPath(agentDir, "sess-auto"), false);
	});
});
