import { createEmptyUsage } from "@caupulican/pi-ai";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { findCutPoint, findTurnStartIndex } from "../src/kernel/compaction/compaction.ts";
import { TokenBudget } from "../src/kernel/compaction/token-budget.ts";
import type { SessionEntry } from "../src/kernel/session/session-entries.ts";
import {
	collectSessionBranch,
	indexSessionTree,
	type SessionTreeEntryLike,
	visitSessionAncestry,
} from "../src/kernel/session/session-tree.ts";

function makeUserEntry(id: string, parentId: string | null, chars: number): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: {
			role: "user",
			content: "u".repeat(Math.max(1, chars)),
			timestamp: 1000,
		},
	};
}

function makeAssistantWithTools(id: string, parentId: string | null, callIds: string[], chars: number): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: "a".repeat(Math.max(1, chars)) },
				...callIds.map((callId) => ({
					type: "toolCall" as const,
					id: callId,
					name: "read",
					arguments: { path: "README.md" },
				})),
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: createEmptyUsage(),
			stopReason: callIds.length > 0 ? "toolUse" : "stop",
			timestamp: 1000,
		},
	};
}

function makeToolResultEntry(id: string, parentId: string | null, callId: string, chars: number): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: {
			role: "toolResult",
			toolCallId: callId,
			toolName: "read",
			content: [{ type: "text", text: "r".repeat(Math.max(1, chars)) }],
			isError: false,
			timestamp: 1000,
		},
	};
}

describe("prop: session-tree ancestry, compaction cut-point, and TokenBudget invariants", () => {
	it("collects valid DAG branches in root-to-leaf order and rejects injected parent cycles", () => {
		const dagArb = fc
			.integer({ min: 1, max: 30 })
			.chain((n) =>
				fc.tuple(
					fc.constant(n),
					fc.array(fc.integer({ min: 0, max: n - 1 }), { minLength: n, maxLength: n }),
					fc.integer({ min: 0, max: n - 1 }),
				),
			);

		fc.assert(
			fc.property(dagArb, ([n, parentPicks, leafIndex]) => {
				const entries: SessionTreeEntryLike[] = [];
				for (let i = 0; i < n; i++) {
					const parentId = i === 0 ? null : `e${parentPicks[i]! % i}`;
					entries.push({ id: `e${i}`, parentId });
				}
				const leafId = `e${leafIndex}`;
				const branch = collectSessionBranch(entries, leafId);
				expect(branch.length).toBeGreaterThanOrEqual(1);
				expect(branch.length).toBeLessThanOrEqual(entries.length);
				expect(branch[branch.length - 1]?.id).toBe(leafId);
				const seen = new Set(branch.map((e) => e.id));
				expect(seen.size).toBe(branch.length);
				for (let i = 1; i < branch.length; i++) {
					expect(branch[i]?.parentId).toBe(branch[i - 1]?.id);
				}

				// Inject a back-edge cycle at the root of the branch
				const cyclic = entries.map((e) => ({ ...e }));
				const rootOfBranch = branch[0]!;
				const rootIdx = Number(rootOfBranch.id.slice(1));
				cyclic[rootIdx] = { id: rootOfBranch.id, parentId: leafId };
				const byId = new Map(cyclic.map((e) => [e.id, e]));
				const reader = { getEntryCount: () => byId.size, getEntry: (id: string) => byId.get(id) };
				for (const source of [byId, reader]) {
					expect(() => visitSessionAncestry(byId.get(leafId), source, () => undefined)).toThrow(
						/parent cycle detected/,
					);
				}
			}),
			{ numRuns: 150 },
		);
	});

	it("indexSessionTree rejects duplicate ids", () => {
		fc.assert(
			fc.property(fc.string({ minLength: 1, maxLength: 12 }), (dupId) => {
				const e1 = makeUserEntry(dupId, null, 10);
				const e2 = makeUserEntry(dupId, dupId, 10);
				expect(() => indexSessionTree([e1, e2])).toThrow(/duplicate entry id/);
			}),
			{ numRuns: 50 },
		);
	});

	it("findCutPoint never lands on a toolResult and aligns with findTurnStartIndex", () => {
		const turnArb = fc.array(
			fc.record({
				userChars: fc.integer({ min: 10, max: 400 }),
				assistantChars: fc.integer({ min: 10, max: 400 }),
				toolCount: fc.integer({ min: 0, max: 3 }),
				toolResultChars: fc.integer({ min: 10, max: 600 }),
			}),
			{ minLength: 1, maxLength: 12 },
		);

		fc.assert(
			fc.property(turnArb, fc.integer({ min: 0, max: 2000 }), (turns, keepRecentTokens) => {
				const entries: SessionEntry[] = [];
				let prevId: string | null = null;
				let seq = 0;
				for (const t of turns) {
					const uId = `e${seq++}`;
					entries.push(makeUserEntry(uId, prevId, t.userChars));
					prevId = uId;
					const callIds = Array.from({ length: t.toolCount }, (_, idx) => `call_${seq}_${idx}`);
					const aId = `e${seq++}`;
					entries.push(makeAssistantWithTools(aId, prevId, callIds, t.assistantChars));
					prevId = aId;
					for (const callId of callIds) {
						const rId = `e${seq++}`;
						entries.push(makeToolResultEntry(rId, prevId, callId, t.toolResultChars));
						prevId = rId;
					}
				}

				const cut = findCutPoint(entries, 0, entries.length, keepRecentTokens);
				expect(cut.firstKeptEntryIndex).toBeGreaterThanOrEqual(0);
				expect(cut.firstKeptEntryIndex).toBeLessThan(entries.length);
				const keptEntry = entries[cut.firstKeptEntryIndex];
				expect(keptEntry?.type).toBe("message");
				if (keptEntry?.type === "message") {
					expect(keptEntry.message.role).not.toBe("toolResult");
				}
				if (cut.isSplitTurn) {
					expect(cut.turnStartIndex).toBeGreaterThanOrEqual(0);
					expect(cut.turnStartIndex).toBeLessThan(cut.firstKeptEntryIndex);
					expect(findTurnStartIndex(entries, cut.turnStartIndex, 0)).toBe(cut.turnStartIndex);
				}
			}),
			{ numRuns: 150 },
		);
	});

	it("TokenBudget maintains clamped ratio and finite non-negative estimates", () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						inputTokens: fc.integer({ min: 1, max: 100_000 }),
						coveredChars: fc.integer({ min: 1, max: 500_000 }),
						deltaChars: fc.integer({ min: 0, max: 50_000 }),
						window: fc.integer({ min: 1024, max: 200_000 }),
					}),
					{ minLength: 1, maxLength: 20 },
				),
				(samples) => {
					const budget = new TokenBudget();
					for (const s of samples) {
						budget.anchor(s.inputTokens, s.coveredChars);
						expect(budget.ratio).toBeGreaterThanOrEqual(2.2);
						expect(budget.ratio).toBeLessThanOrEqual(6);
						const delta = budget.estimateDelta(s.deltaChars);
						const total = budget.current(s.deltaChars, s.window);
						expect(Number.isFinite(delta)).toBe(true);
						expect(delta).toBeGreaterThanOrEqual(0);
						expect(Number.isFinite(total)).toBe(true);
						expect(total).toBeGreaterThanOrEqual(delta);
					}
				},
			),
			{ numRuns: 150 },
		);
	});
});
