import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Api, Model } from "@caupulican/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { bindPeerSession } from "../src/core/expert-routing/peer-review-session.ts";
import {
	type PeerSessionBinding,
	PeerSessionStore,
	type PeerSessionTurn,
} from "../src/core/expert-routing/peer-session-store.ts";
import { peerSessionFile } from "../src/core/storage/agent-paths.ts";
import { orchestrationSessionDir, ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

const model: Model<Api> = {
	id: "reviewer",
	name: "Reviewer",
	api: "openai-completions",
	provider: "fixture",
	baseUrl: "https://reviewer.example.invalid",
	input: ["text"],
	reasoning: true,
	contextWindow: 32_000,
	maxTokens: 8_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function attempt(index: number): string {
	return `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
}

function reviewId(index: number): string {
	return index.toString(16).padStart(64, "0");
}

function binding(index: number, partition = "a".repeat(64)): PeerSessionBinding {
	return { partition, attempt: attempt(index) };
}

function turn(owner: PeerSessionBinding, id: string, request: string, timestamp: number): PeerSessionTurn {
	return {
		attempt: owner.attempt,
		reviewId: id,
		timestamp,
		request,
		answer: [{ type: "text", text: `Answer ${timestamp}` }],
		historyTurns: 0,
		cacheReadTokens: 0,
	};
}

function persistentManager(agentDir: string, cwd: string): SessionManager {
	return SessionManager.create(cwd, ownerSessionStorageRoots(agentDir));
}

describe("PeerSessionStore", () => {
	it("recovers the exact saved attempt across foreground managers in one orchestration home", async () => {
		const temporary = mkdtempSync(join(tmpdir(), "pi-peer-session-restart-"));
		try {
			const agentDir = join(temporary, "agent");
			const checkout = join(temporary, "checkout");
			mkdirSync(agentDir);
			mkdirSync(checkout);
			const roots = ownerSessionStorageRoots(agentDir);
			const firstManager = persistentManager(agentDir, checkout);
			firstManager.appendCustomEntry("peer-session-test-owner", {});
			firstManager.flushBufferedEntries();
			const firstStore = new PeerSessionStore(() => firstManager);
			const firstBinding = bindPeerSession(checkout, model);
			const savedReviewId = reviewId(1);
			const sessionId = await firstStore.use(firstBinding, undefined, async (lease) => {
				expect(lease.persistent).toBe(true);
				lease.append(turn(firstBinding, savedReviewId, "exact request snapshot", 1));
				return lease.id;
			});

			const secondManager = SessionManager.open(firstManager.getSessionFile()!, roots);
			expect(secondManager.getSessionId()).toBe(firstManager.getSessionId());
			const secondStore = new PeerSessionStore(() => secondManager);
			const recovered = secondStore.recover(firstBinding, savedReviewId);
			expect(recovered).toMatchObject({
				turn: { attempt: firstBinding.attempt, reviewId: savedReviewId, request: "exact request snapshot" },
				session: { id: sessionId, persistent: true, consultation: 1, historyTurns: 0, cacheReadTokens: 0 },
			});
			expect(secondStore.recover({ ...firstBinding, attempt: attempt(2) }, savedReviewId)).toBeUndefined();
			expect(secondStore.recover(firstBinding, reviewId(2))).toBeUndefined();
			await expect(secondStore.use(firstBinding, undefined, async () => "must not rerun")).rejects.toThrow(
				/recover_result/,
			);

			const otherRootManager = persistentManager(agentDir, checkout);
			const otherRootStore = new PeerSessionStore(() => otherRootManager);
			expect(otherRootManager.getSessionId()).not.toBe(firstManager.getSessionId());
			expect(otherRootStore.recover(firstBinding, savedReviewId)).toBeUndefined();
			const otherRootBinding = { ...firstBinding, attempt: attempt(3) };
			await otherRootStore.use(otherRootBinding, undefined, async (lease) => {
				expect(lease.turns.map((item) => item.reviewId)).toContain(savedReviewId);
				lease.append(turn(otherRootBinding, reviewId(3), "another root's project consultation", 3));
			});
			expect(firstStore.recover(firstBinding, savedReviewId)?.turn.request).toBe("exact request snapshot");
			firstStore.published(firstBinding, savedReviewId);
			expect(firstStore.recover(firstBinding, savedReviewId)).toBeUndefined();
		} finally {
			rmSync(temporary, { recursive: true, force: true });
		}
	});

	it("partitions by checkout, provider, base URL, and orchestration home", async () => {
		const temporary = mkdtempSync(join(tmpdir(), "pi-peer-session-partitions-"));
		try {
			const agentDir = join(temporary, "agent-one");
			const otherAgentDir = join(temporary, "agent-two");
			const checkout = join(temporary, "checkout-one");
			const otherCheckout = join(temporary, "checkout-two");
			for (const path of [agentDir, otherAgentDir, checkout, otherCheckout]) mkdirSync(path);
			const canonical = bindPeerSession(checkout, model);
			expect(bindPeerSession(otherCheckout, model).partition).not.toBe(canonical.partition);
			expect(bindPeerSession(checkout, { ...model, provider: "other-provider" }).partition).not.toBe(
				canonical.partition,
			);
			expect(bindPeerSession(checkout, { ...model, baseUrl: "https://other.example.invalid" }).partition).not.toBe(
				canonical.partition,
			);

			const manager = persistentManager(agentDir, checkout);
			const store = new PeerSessionStore(() => manager);
			const id = reviewId(3);
			await store.use(canonical, undefined, async (lease) => {
				lease.append(turn(canonical, id, "bound to one checkout and provider endpoint", 3));
			});

			const otherHome = new PeerSessionStore(() => persistentManager(otherAgentDir, checkout));
			expect(otherHome.recover(canonical, id)).toBeUndefined();
			expect(store.recover(bindPeerSession(otherCheckout, model), id)).toBeUndefined();
			expect(store.recover(bindPeerSession(checkout, { ...model, provider: "other-provider" }), id)).toBeUndefined();
			expect(
				store.recover(bindPeerSession(checkout, { ...model, baseUrl: "https://other.example.invalid" }), id),
			).toBeUndefined();
		} finally {
			rmSync(temporary, { recursive: true, force: true });
		}
	});

	it("retains only a bounded suffix of complete exchanges by count and bytes", async () => {
		const temporary = mkdtempSync(join(tmpdir(), "pi-peer-session-retention-"));
		try {
			const agentDir = join(temporary, "agent");
			const checkout = join(temporary, "checkout");
			mkdirSync(agentDir);
			mkdirSync(checkout);
			const manager = persistentManager(agentDir, checkout);
			const store = new PeerSessionStore(() => manager);
			const partition = "b".repeat(64);
			const firstBinding = binding(1, partition);
			for (let index = 1; index <= 13; index++) {
				const owner = binding(index, partition);
				await store.use(owner, undefined, async (lease) => {
					if (index === 1) expect(lease.id).toBeDefined();
					lease.append(turn(owner, reviewId(index), `request-${index}`, index));
				});
				store.published(owner, reviewId(index));
			}
			expect(store.recover(firstBinding, reviewId(1))).toBeUndefined();
			const historyOwner = binding(100, partition);
			await store.use(historyOwner, undefined, async (lease) => {
				expect(lease.completed).toBe(13);
				expect(lease.turns).toHaveLength(12);
				expect(lease.turns.map((item) => item.attempt)).toEqual(
					Array.from({ length: 12 }, (_, index) => attempt(index + 2)),
				);
			});

			const pendingPartition = "8".repeat(64);
			const pendingOwner = binding(60, pendingPartition);
			const pendingReviewId = reviewId(60);
			await store.use(pendingOwner, undefined, async (lease) => {
				lease.append(turn(pendingOwner, pendingReviewId, "unpublished exact recovery", 60));
			});
			for (let index = 1; index <= 13; index++) {
				const publishedOwner = binding(index + 60, pendingPartition);
				await store.use(publishedOwner, undefined, async (lease) => {
					lease.append(turn(publishedOwner, reviewId(index + 60), `published-${index}`, index + 60));
				});
				store.published(publishedOwner, reviewId(index + 60));
			}
			expect(store.recover(pendingOwner, pendingReviewId)?.turn.request).toBe("unpublished exact recovery");
			store.published(pendingOwner, pendingReviewId);
			expect(store.recover(pendingOwner, pendingReviewId)).toBeUndefined();

			const byteBoundPartition = "c".repeat(64);
			const byteBoundStore = new PeerSessionStore(() => manager);
			const largeRequest = `whole-exchange-${"x".repeat(220_000)}`;
			for (let index = 1; index <= 5; index++) {
				const owner = binding(index + 20, byteBoundPartition);
				await byteBoundStore.use(owner, undefined, async (lease) => {
					lease.append(turn(owner, reviewId(index + 20), largeRequest, index));
				});
				byteBoundStore.published(owner, reviewId(index + 20));
			}
			const byteBoundHistoryOwner = binding(30, byteBoundPartition);
			await byteBoundStore.use(byteBoundHistoryOwner, undefined, async (lease) => {
				expect(lease.turns.map((item) => item.attempt)).toEqual(
					Array.from({ length: 4 }, (_, index) => attempt(index + 22)),
				);
				expect(lease.turns.every((item) => item.request === largeRequest)).toBe(true);
			});
			const transcript = readFileSync(
				peerSessionFile(manager.getStorageRoots().orchestrationHome, byteBoundPartition),
				"utf8",
			);
			expect(Buffer.byteLength(transcript)).toBeLessThanOrEqual(1024 * 1024);
		} finally {
			rmSync(temporary, { recursive: true, force: true });
		}
	});

	it("keeps in-memory transcripts manager-local and off disk", async () => {
		const temporary = mkdtempSync(join(tmpdir(), "pi-peer-session-memory-"));
		try {
			const agentDir = join(temporary, "agent");
			const checkout = join(temporary, "checkout");
			mkdirSync(agentDir);
			mkdirSync(checkout);
			const roots = ownerSessionStorageRoots(agentDir);
			const firstManager = SessionManager.inMemory(roots, checkout);
			const firstStore = new PeerSessionStore(() => firstManager);
			const owner = binding(31);
			const id = reviewId(31);
			await firstStore.use(owner, undefined, async (lease) => {
				expect(lease.persistent).toBe(false);
				lease.append(turn(owner, id, "memory only", 31));
			});
			expect(firstStore.recover(owner, id)?.session.persistent).toBe(false);
			expect(existsSync(peerSessionFile(roots.orchestrationHome, owner.partition))).toBe(false);
			expect(existsSync(orchestrationSessionDir(roots.orchestrationHome, firstManager.getSessionId()))).toBe(false);

			const secondStore = new PeerSessionStore(() => SessionManager.inMemory(roots, checkout));
			expect(secondStore.recover(owner, id)).toBeUndefined();
		} finally {
			rmSync(temporary, { recursive: true, force: true });
		}
	});

	it("rejects a concurrent in-memory writer, releases it on cancellation, and keeps the empty session", async () => {
		const temporary = mkdtempSync(join(tmpdir(), "pi-peer-session-cancel-"));
		try {
			const agentDir = join(temporary, "agent");
			const checkout = join(temporary, "checkout");
			mkdirSync(agentDir);
			mkdirSync(checkout);
			const manager = SessionManager.inMemory(ownerSessionStorageRoots(agentDir), checkout);
			const store = new PeerSessionStore(() => manager);
			const partition = "d".repeat(64);
			const active = binding(40, partition);
			const aborter = new AbortController();
			let entered!: () => void;
			const started = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const first = store.use(active, aborter.signal, async (lease) => {
				const sessionId = lease.id;
				entered();
				await new Promise<void>((_resolve, reject) => {
					aborter.signal.addEventListener("abort", () => reject(new Error("review cancelled")), { once: true });
				});
				return sessionId;
			});
			await started;
			const blockedRun = vi.fn(async () => "unexpected");
			await expect(store.use(binding(41, partition), undefined, blockedRun)).rejects.toThrow(/busy/i);
			expect(blockedRun).not.toHaveBeenCalled();
			aborter.abort();
			await expect(first).rejects.toThrow("review cancelled");

			const next = binding(42, partition);
			const sessionId = await store.use(next, undefined, async (lease) => {
				expect(lease.completed).toBe(0);
				expect(lease.turns).toHaveLength(0);
				lease.append(turn(next, reviewId(42), "after cancellation", 42));
				return lease.id;
			});
			expect(store.recover(next, reviewId(42))?.session.id).toBe(sessionId);
			expect(existsSync(peerSessionFile(manager.getStorageRoots().orchestrationHome, partition))).toBe(false);
		} finally {
			rmSync(temporary, { recursive: true, force: true });
		}
	});

	it("fails closed on malformed, wrong-project, and stale transcript data", async () => {
		const temporary = mkdtempSync(join(tmpdir(), "pi-peer-session-corrupt-"));
		try {
			const agentDir = join(temporary, "agent");
			const checkout = join(temporary, "checkout");
			mkdirSync(agentDir);
			mkdirSync(checkout);
			const manager = persistentManager(agentDir, checkout);
			const store = new PeerSessionStore(() => manager);
			const owner = binding(50, "e".repeat(64));
			const path = peerSessionFile(manager.getStorageRoots().orchestrationHome, owner.partition);
			mkdirSync(dirname(path), { recursive: true });
			const noReview = vi.fn(async () => "must not run");
			writeFileSync(path, "not json");
			await expect(store.use(owner, undefined, noReview)).rejects.toThrow();

			writeFileSync(
				path,
				JSON.stringify({
					version: 1,
					partition: "f".repeat(64),
					id: attempt(50),
					completed: 0,
					turns: [],
				}),
			);
			await expect(store.use(owner, undefined, noReview)).rejects.toThrow(/another project/i);

			writeFileSync(
				path,
				JSON.stringify({ version: 1, partition: owner.partition, id: "bad-session-id", completed: 0, turns: [] }),
			);
			await expect(store.use(owner, undefined, noReview)).rejects.toThrow(/malformed/i);
			expect(noReview).not.toHaveBeenCalled();

			const staleOwner = binding(51, "9".repeat(64));
			const stalePath = peerSessionFile(manager.getStorageRoots().orchestrationHome, staleOwner.partition);
			const foreignState = JSON.stringify({
				version: 1,
				partition: staleOwner.partition,
				id: attempt(51),
				completed: 0,
				turns: [],
			});
			await expect(
				store.use(staleOwner, undefined, async (lease) => {
					const initial = JSON.parse(readFileSync(stalePath, "utf8")) as { completed: number; turns: unknown[] };
					expect(initial).toMatchObject({ completed: 0, turns: [] });
					writeFileSync(stalePath, foreignState);
					lease.append(turn(staleOwner, reviewId(51), "late writer", 51));
				}),
			).rejects.toThrow(/changed while the reviewer was working/i);
			expect(readFileSync(stalePath, "utf8")).toBe(foreignState);
			expect(store.recover(staleOwner, reviewId(51))?.turn.request).toBe("late writer");
			store.published(staleOwner, reviewId(51));
		} finally {
			rmSync(temporary, { recursive: true, force: true });
		}
	});
});
