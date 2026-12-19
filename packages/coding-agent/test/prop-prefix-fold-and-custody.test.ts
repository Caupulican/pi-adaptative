import { createEmptyUsage } from "@caupulican/pi-ai";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CacheCustody } from "../src/core/context/cache-custody.ts";
import { applyContextGc, packSupersededHostRecords } from "../src/core/context/context-gc.ts";
import { advanceMessageContentRevision } from "../src/kernel/message-revision.ts";
import { PrefixFold, takePrefixFoldOperations } from "../src/kernel/prefix-fold.ts";
import type { AgentMessage } from "../src/kernel/types.ts";

interface FoldItem {
	id: number;
	weight: number;
}

interface FoldState {
	sum: number;
	ids: number[];
}

function coldFold(items: readonly FoldItem[], end: number): FoldState {
	const state: FoldState = { sum: 0, ids: [] };
	for (let i = 0; i < end; i++) {
		const item = items[i]!;
		state.sum += item.weight;
		state.ids.push(item.id);
	}
	return state;
}

function makeToolPair(idx: number, payloadChars: number): [AgentMessage, AgentMessage] {
	const callId = `call_${idx}`;
	const assistant: AgentMessage = {
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: callId,
				name: "read",
				arguments: { path: `src/file_${idx}.ts` },
			},
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: createEmptyUsage(),
		stopReason: "toolUse",
		timestamp: 1000 + idx,
	};
	const result: AgentMessage = {
		role: "toolResult",
		toolCallId: callId,
		toolName: "read",
		content: [{ type: "text", text: "x".repeat(payloadChars) }],
		isError: idx % 5 === 0,
		timestamp: 1000 + idx,
	};
	return [assistant, result];
}

describe("prop: PrefixFold, CacheCustody, and ContextGc invariants", () => {
	beforeEach(() => {
		takePrefixFoldOperations();
	});

	afterEach(() => {
		takePrefixFoldOperations();
	});

	it("PrefixFold matches cold fold across appends, truncations, replacements, and content-epoch edits", () => {
		type Step =
			| { op: "append"; weight: number }
			| { op: "truncate"; keep: number }
			| { op: "replace"; idx: number; weight: number }
			| { op: "mutate_in_place"; idx: number; weight: number }
			| { op: "fold_prefix"; endRatio: number };

		const stepArb: fc.Arbitrary<Step> = fc.oneof(
			fc.record({ op: fc.constant("append" as const), weight: fc.integer({ min: 1, max: 100 }) }),
			fc.record({ op: fc.constant("truncate" as const), keep: fc.integer({ min: 0, max: 20 }) }),
			fc.record({
				op: fc.constant("replace" as const),
				idx: fc.integer({ min: 0, max: 20 }),
				weight: fc.integer({ min: 1, max: 100 }),
			}),
			fc.record({
				op: fc.constant("mutate_in_place" as const),
				idx: fc.integer({ min: 0, max: 20 }),
				weight: fc.integer({ min: 1, max: 100 }),
			}),
			fc.record({ op: fc.constant("fold_prefix" as const), endRatio: fc.integer({ min: 0, max: 10 }) }),
		);

		fc.assert(
			fc.property(fc.array(stepArb, { minLength: 1, maxLength: 30 }), (steps) => {
				const fold = new PrefixFold<FoldItem, FoldState>(
					() => ({ sum: 0, ids: [] }),
					(state, item) => {
						state.sum += item.weight;
						state.ids.push(item.id);
					},
				);
				let items: FoldItem[] = [];
				let nextId = 1;

				for (const step of steps) {
					if (step.op === "append") {
						items = [...items, { id: nextId++, weight: step.weight }];
						const beforeOps = takePrefixFoldOperations();
						void beforeOps;
						const got = fold.fold(items);
						const ops = takePrefixFoldOperations();
						expect(got).toEqual(coldFold(items, items.length));
						expect(ops).toBeLessThanOrEqual(items.length + 1);
					} else if (step.op === "truncate") {
						items = items.slice(0, Math.min(items.length, step.keep));
						const got = fold.fold(items);
						expect(got).toEqual(coldFold(items, items.length));
					} else if (step.op === "replace" && items.length > 0) {
						const idx = step.idx % items.length;
						items = items.slice();
						items[idx] = { id: nextId++, weight: step.weight };
						const got = fold.fold(items);
						expect(got).toEqual(coldFold(items, items.length));
					} else if (step.op === "mutate_in_place" && items.length > 0) {
						const idx = step.idx % items.length;
						const target = items[idx]!;
						target.weight = step.weight;
						advanceMessageContentRevision(target);
						const got = fold.fold(items);
						expect(got).toEqual(coldFold(items, items.length));
					} else if (step.op === "fold_prefix") {
						const end = items.length === 0 ? 0 : Math.floor((items.length * step.endRatio) / 10);
						const got = fold.fold(items, end);
						expect(got).toEqual(coldFold(items, end));
					}
				}
			}),
			{ numRuns: 120 },
		);
	});

	it("CacheCustody isolates conversations, consumes tokens on one request, and pins reasoning", () => {
		const convArb = fc.constantFrom<string | undefined>(undefined, "worker-1", "worker-2");
		const levelArb = fc.constantFrom<string | undefined>("low", "medium", "high");

		fc.assert(
			fc.property(
				fc.array(
					fc.oneof(
						fc.record({
							kind: fc.constant("sanction" as const),
							conv: convArb,
							tag: fc.constantFrom("gc", "compaction", "owner"),
						}),
						fc.record({
							kind: fc.constant("classify" as const),
							conv: convArb,
							intact: fc.boolean(),
							reasoning: levelArb,
						}),
						fc.record({
							kind: fc.constant("admit_reasoning" as const),
							conv: convArb,
							base: levelArb,
							adjusted: levelArb,
							free: fc.boolean(),
						}),
					),
					{ minLength: 1, maxLength: 30 },
				),
				(ops) => {
					const custody = new CacheCustody();
					const modelTokens = new Map<string, string[]>();
					const modelSent = new Map<string, string | undefined>();
					const modelReasoningState = new Map<string, { sent: string | undefined; base: string | undefined }>();

					for (const op of ops) {
						const convKey = op.conv ?? "";
						if (op.kind === "sanction") {
							custody.sanction(op.tag, `reason:${op.tag}`, op.conv ? { conversation: op.conv } : {});
							const list = modelTokens.get(convKey) ?? [];
							list.push(op.tag);
							modelTokens.set(convKey, list);
						} else if (op.kind === "admit_reasoning") {
							const laneKey = `${convKey}\u0001main`;
							const prev = modelReasoningState.get(laneKey);
							const actual = custody.admitReasoning(op.conv, "main", op.base, op.adjusted, () => op.free);
							if (
								!prev ||
								op.adjusted === prev.sent ||
								op.base !== prev.base ||
								op.adjusted === op.base ||
								op.free
							) {
								expect(actual).toBe(op.adjusted);
							} else {
								expect(actual).toBe(prev.sent);
							}
							if (prev && actual !== prev.sent) {
								const list = modelTokens.get(convKey) ?? [];
								list.push("reasoning");
								modelTokens.set(convKey, list);
							}
							modelReasoningState.set(laneKey, { sent: actual, base: op.base });
						} else {
							const laneKey = `${convKey}\u0001main`;
							const firstOnLane = !modelSent.has(laneKey);
							const reasoningChanged = !firstOnLane && modelSent.get(laneKey) !== op.reasoning;
							modelSent.set(laneKey, op.reasoning);
							const tokens = modelTokens.get(convKey) ?? [];
							modelTokens.delete(convKey);

							const res = custody.classify({
								conversation: op.conv,
								lane: "main",
								prefixIntact: op.intact,
								reasoning: op.reasoning,
							});
							if (op.intact && !reasoningChanged) {
								expect(res.classification).toBe("append");
							} else if (tokens.length > 0) {
								expect(res.classification).toBe("sanctioned");
							} else {
								expect(res.classification).toBe("unsanctioned");
							}
						}
					}
				},
			),
			{ numRuns: 120 },
		);
	});

	it("applyContextGc preserves frozen prefix and toolCall/isError identities; packSupersededHostRecords is idempotent", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 2, max: 12 }),
				fc.integer({ min: 1, max: 6 }),
				fc.integer({ min: 0, max: 10 }),
				(pairCount, preserveRecent, frozenRaw) => {
					const messages: AgentMessage[] = [];
					for (let i = 0; i < pairCount; i++) {
						const [a, r] = makeToolPair(i, 600 + i * 50);
						messages.push(a, r);
					}
					const frozenBelow = Math.min(frozenRaw, messages.length);
					const res = applyContextGc(messages, {
						enabled: true,
						preserveRecentMessages: preserveRecent,
						packStrideMessages: 1,
						minToolResultChars: 100,
						tools: ["read"],
						writePayloads: false,
						frozenBelow,
					});

					expect(res.messages.length).toBe(messages.length);
					for (let i = 0; i < frozenBelow; i++) {
						expect(res.messages[i]).toEqual(messages[i]);
					}
					for (let i = 0; i < messages.length; i++) {
						const orig = messages[i]!;
						const next = res.messages[i]!;
						expect(next.role).toBe(orig.role);
						if (orig.role === "toolResult" && next.role === "toolResult") {
							expect(next.toolCallId).toBe(orig.toolCallId);
							expect(next.isError).toBe(orig.isError);
						}
					}
				},
			),
			{ numRuns: 100 },
		);

		fc.assert(
			fc.property(
				fc.array(fc.constantFrom("goal_state", "memory_context", "skill_context"), { minLength: 1, maxLength: 15 }),
				(kinds) => {
					const msgs: AgentMessage[] = kinds.map((k, idx) => ({
						role: "custom",
						customType: k,
						content: `body-${idx}`,
						display: false,
						timestamp: idx,
					}));
					const once = packSupersededHostRecords(msgs);
					const twice = packSupersededHostRecords(once);
					expect(twice).toEqual(once);
				},
			),
			{ numRuns: 100 },
		);
	});
});
