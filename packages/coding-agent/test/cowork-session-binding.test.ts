import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoworkBridge, coworkSocketPath, sendCoworkVerdict } from "../src/core/cowork/bridge.ts";
import { ManagedWindowManager } from "../src/core/cowork/managed-window-manager.ts";
import { CoworkReviewState, normalizeCoworkRelPath } from "../src/core/cowork/review-state.ts";
import { SessionCoworkBinding } from "../src/core/cowork/session-binding.ts";
import type {
	CoworkSettings,
	CoworkVerdictEvent,
	ManagedWindowHandle,
	ManagedWindowSpec,
} from "../src/kernel/cowork-contracts.ts";

function makeTempDir(): string {
	return mkdtempSync(join(tmpdir(), "pi-cw-"));
}

function makeBinding(
	agentDir: string,
	cwd: string,
	settings: CoworkSettings,
	overrides?: {
		sessionId?: string;
		interactiveTty?: boolean;
		onOwnerSteer?: (text: string, event: CoworkVerdictEvent) => void;
		onOwnerFollowUp?: (text: string, event: CoworkVerdictEvent) => void;
		onWarning?: (message: string) => void;
	},
): SessionCoworkBinding {
	return new SessionCoworkBinding({
		sessionId: overrides?.sessionId ?? "sess-cowork-1",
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

	it("starts and disposes the Unix socket bridge cleanly in a temp agentDir", async () => {
		const agentDir = makeTempDir();
		tempDirs.push(agentDir);
		const repoDir = makeTempDir();
		tempDirs.push(repoDir);
		const sessionId = "sess-life-1";
		const sockPath = coworkSocketPath(agentDir, sessionId);
		const binding = makeBinding(agentDir, repoDir, { autoMode: "manual", keepOpenOnExit: false }, { sessionId });

		await binding.ensureStarted();
		expect(existsSync(sockPath)).toBe(true);
		expect(binding.getWindowManager()).toBeDefined();

		// Idempotent start keeps the same socket intact.
		await binding.ensureStarted();
		expect(existsSync(sockPath)).toBe(true);

		await binding.dispose();
		expect(existsSync(sockPath)).toBe(false);
		expect(binding.getWindowManager()).toBeUndefined();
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
			expect(existsSync(bridge.socketPath)).toBe(true);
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
		expect(existsSync(bridge.socketPath)).toBe(false);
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
		const state = new CoworkReviewState();
		const repo = makeTempDir();
		tempDirs.push(repo);
		state.applyVerdict({
			verdict: "block",
			repoRoot: repo,
			file: "src/unhashed.ts",
			reason: "Needs review",
			at: 20,
		});
		// Non-git temp dir yields undefined hash; block must remain active instead of silently clearing.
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
		expect(existsSync(coworkSocketPath(agentDir, "sess-nontty"))).toBe(false);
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
		expect(existsSync(coworkSocketPath(agentDir, "sess-off"))).toBe(false);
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
		expect(existsSync(coworkSocketPath(agentDir, "sess-auto"))).toBe(false);
	});
});
