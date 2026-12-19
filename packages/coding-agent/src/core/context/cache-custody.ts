/**
 * Cache custody: the provider-visible surface of each lane (system prompt, tools, reasoning, and the
 * messages already sent) changes only through a gate, and every request is classified against it.
 *
 * - The guard classifies each request: a pure append; a `sanctioned` break (the gate issued a token for
 *   this conversation's next request: a priced GC pack, a compaction, an owner action); or an
 *   `unsanctioned` break at a kind and index. Unsanctioned breaks are recorded, never repaired silently:
 *   each one is a harness defect that cost a cache write nobody priced.
 * - The gate is the only way to change the surface. Mandatory kinds (owner actions, authority or safety
 *   removals) pass at once; a priced kind passes when its price admits it; anything else waits in the
 *   queue for a cold moment (the lane's cache is gone anyway, or a compaction rewrote it), when all
 *   waiting breaks apply together.
 * - Reasoning is surface too: a lane's reasoning level is pinned to what it last sent. The owner's own
 *   change passes, and so does the owner's cost ceiling; a host adjustment passes only when it is free,
 *   otherwise the pinned level is kept.
 *
 * Every lane belongs to a conversation: the session's own (`conversation` omitted) or a worker's. A
 * token is good for its conversation's next request only, so that request consumes every matching-lane
 * and conversation-wide token while preserving tokens explicitly scoped to sibling lanes.
 */

import type { RequestPrefixEvidence } from "../../kernel/session/session-entries.ts";
import {
	PrefixCustodyGate,
	type PrefixMutation,
	type PrefixMutationDecision,
	type PromptPrefix,
} from "../context-engine/index.ts";

function custodyKindForMutation(kind: PrefixMutation["kind"]): string {
	switch (kind) {
		case "compact":
			return "compaction";
		case "cold_skill_swap":
			return "skill";
		default:
			return kind;
	}
}

export type CacheBreakClassification =
	| { readonly classification: "append" }
	| { readonly classification: "first" }
	| { readonly classification: "sanctioned"; readonly kind: string; readonly reason: string }
	| { readonly classification: "unsanctioned"; readonly kind: string; readonly index?: number };

/** Where a token applies: a conversation (the session's own when omitted) and, optionally, one lane of it. */
export interface CustodyTarget {
	readonly conversation?: string;
	readonly lane?: string;
	/** A frame rebuild covers only a changed user row in that leading frame. */
	readonly userFrameLength?: number;
}

/** The prompt revision and memory variant a foreground request actually sent. */
export interface SentSystemPrompt {
	readonly lineage: "owner" | "memory-withheld";
	readonly revision?: { readonly reason: string };
}

export interface CustodyRequestFacts extends Readonly<RequestPrefixEvidence> {
	readonly prompt?: SentSystemPrompt;
	readonly conversation?: string;
	readonly lane: string;
	readonly reasoning?: string;
}

export interface DeferredBreak {
	readonly kind: string;
	readonly reason: string;
	/** Makes the change when the break is allowed; called once. */
	readonly apply: () => void;
	/** An asynchronous publisher sanctions at its own commit admission, after preparation. */
	readonly sanctionOnApply?: false;
}

interface Token extends Pick<CustodyTarget, "lane" | "userFrameLength"> {
	readonly kind: string;
	readonly reason: string;
}

const SESSION_CONVERSATION = "";

function laneKey(conversation: string | undefined, lane: string): string {
	return `${conversation ?? SESSION_CONVERSATION}\u0001${lane}`;
}

function targetOf(conversation: string | undefined, lane: string): CustodyTarget {
	return conversation ? { conversation, lane } : { lane };
}

export class CacheCustody {
	private readonly tokens = new Map<string, Token[]>();
	private readonly queue: DeferredBreak[] = [];
	private readonly reasoning = new Map<string, { sent: string | undefined; base: string | undefined }>();
	private readonly lastSent = new Map<string, Pick<CustodyRequestFacts, "reasoning" | "prompt">>();
	private readonly prefixGate = new PrefixCustodyGate();

	/** Validate a structured PrefixMutation against the current PromptPrefix without mutating custody state. */
	validatePrefixMutation(prefix: PromptPrefix, mutation: PrefixMutation): PrefixMutationDecision {
		return this.prefixGate.validate(prefix, mutation);
	}

	/** Validate/apply a PrefixMutation and sanction its custody token when it advances the prefix epoch. */
	applyPrefixMutation(
		prefix: PromptPrefix,
		mutation: PrefixMutation,
		target: CustodyTarget = {},
	): { readonly decision: PrefixMutationDecision; readonly prefix: PromptPrefix } {
		const result = this.prefixGate.apply(prefix, mutation);
		if (result.decision.allowed && result.decision.advancesEpoch) {
			this.sanction(custodyKindForMutation(mutation.kind), result.decision.reason, target);
		}
		return result;
	}

	/** Issue a token: the conversation's next request (on `lane`, or any lane) may break the prefix for `kind`. */
	sanction(kind: string, reason: string, target: CustodyTarget = {}): void {
		const conversation = target.conversation ?? SESSION_CONVERSATION;
		const list = this.tokens.get(conversation) ?? [];
		list.push({ kind, reason, lane: target.lane, userFrameLength: target.userFrameLength });
		this.tokens.set(conversation, list);
	}

	/**
	 * The gate for a change that would break the surface. Mandatory changes and admitted prices apply
	 * now and are sanctioned; the rest wait for `flushColdMoment`, the latest of each kind.
	 */
	request(
		input: DeferredBreak & {
			readonly mandatory?: boolean;
			readonly admitted?: boolean;
			readonly target?: CustodyTarget;
		},
	): "applied" | "deferred" {
		if (input.mandatory || input.admitted) {
			if (input.sanctionOnApply !== false) this.sanction(input.kind, input.reason, input.target);
			input.apply();
			return "applied";
		}
		// One waiting change per kind: a newer request of the same kind supersedes the one waiting.
		this.withdraw(input.kind);
		this.queue.push({
			kind: input.kind,
			reason: input.reason,
			apply: input.apply,
			sanctionOnApply: input.sanctionOnApply,
		});
		return "deferred";
	}

	/** A cold moment of the session: every waiting break applies together, sanctioned for its next request. */
	flushColdMoment(reason: string): string[] {
		const flushed = this.queue.splice(0);
		for (const pending of flushed) {
			if (pending.sanctionOnApply !== false)
				this.sanction(pending.kind, `${pending.reason} (at a cold moment: ${reason})`);
			pending.apply();
		}
		return flushed.map((pending) => pending.kind);
	}

	/** The surface already is what a waiting change of `kind` wanted to reach, or it is no longer wanted. */
	withdraw(kind: string): void {
		const waiting = this.queue.findIndex((pending) => pending.kind === kind);
		if (waiting >= 0) this.queue.splice(waiting, 1);
	}

	get deferredCount(): number {
		return this.queue.length;
	}

	/**
	 * The reasoning a request on `lane` of `conversation` sends. `base` is the conversation's own level
	 * (the owner's choice), `adjusted` what the host's per-request policies made of it. A lane keeps
	 * sending the level it last sent unless the owner changed the base, the request returns to the base,
	 * or `isFree()` says the change costs no cache.
	 */
	admitReasoning(
		conversation: string | undefined,
		lane: string,
		base: string | undefined,
		adjusted: string | undefined,
		isFree: () => boolean,
	): string | undefined {
		const key = laneKey(conversation, lane);
		const state = this.reasoning.get(key);
		const send = (value: string | undefined, sanctionReason?: string) => {
			if (sanctionReason !== undefined && state && value !== state.sent)
				this.sanction("reasoning", sanctionReason, targetOf(conversation, lane));
			this.reasoning.set(key, { sent: value, base });
			return value;
		};
		if (!state || adjusted === state.sent) return send(adjusted);
		if (base !== state.base) return send(adjusted, "the owner changed the reasoning level");
		// The owner's own level is authoritative: a lane an earlier host adjustment left elsewhere returns to it.
		if (adjusted === base) return send(adjusted, "the lane returned to the owner's reasoning level");
		if (isFree()) return send(adjusted, "the lane's cache is already gone");
		return send(state.sent);
	}

	/**
	 * A mandatory reasoning change after the gate (the owner's cost ceiling downgrading the level): it
	 * passes, sanctioned, and becomes what the lane last sent.
	 */
	overrideReasoning(conversation: string | undefined, lane: string, value: string | undefined, reason: string): void {
		const key = laneKey(conversation, lane);
		const state = this.reasoning.get(key);
		if (!state || state.sent === value) return;
		this.sanction("reasoning", reason, targetOf(conversation, lane));
		this.reasoning.set(key, { sent: value, base: state.base });
	}

	/** The guard: classify one request against its lane's surface, consuming its conversation's tokens. */
	classify(facts: CustodyRequestFacts): CacheBreakClassification {
		const key = laneKey(facts.conversation, facts.lane);
		const previous = this.lastSent.get(key);
		const reasoningChanged = previous !== undefined && previous.reasoning !== facts.reasoning;
		this.lastSent.set(key, { reasoning: facts.reasoning, prompt: facts.prompt });
		const conversation = facts.conversation ?? SESSION_CONVERSATION;
		const pending = this.tokens.get(conversation) ?? [];
		const retained = pending.filter((candidate) => candidate.lane !== undefined && candidate.lane !== facts.lane);
		if (retained.length > 0) this.tokens.set(conversation, retained);
		else this.tokens.delete(conversation);
		const matches = ({ userFrameLength }: Token) =>
			userFrameLength === undefined ||
			(!reasoningChanged &&
				facts.firstDivergentKind === "user" &&
				facts.firstDivergentIndex !== undefined &&
				facts.firstDivergentIndex >= 0 &&
				facts.firstDivergentIndex < userFrameLength);
		const token =
			pending.find((candidate) => candidate.lane === facts.lane && matches(candidate)) ??
			pending.find((candidate) => candidate.lane === undefined && matches(candidate));
		const unknownPrefix = facts.prefixIntact === "unknown" || facts.prefixIntact === undefined;
		// Nothing to compare against: the lane's first request in this process.
		if (!previous && unknownPrefix) return { classification: "first" };
		const rewritten = facts.prefixIntact === false;
		if (!rewritten && !reasoningChanged) return { classification: "append" };
		if (token) return { classification: "sanctioned", kind: token.kind, reason: token.reason };
		// Owner edits apply to every lane when it next sends the revised prompt, while the
		// memory variant can switch independently on each lane. Neither excuses drift in another surface.
		const prompt = facts.prompt;
		if (
			!reasoningChanged &&
			facts.systemPromptOnly &&
			facts.firstDivergentKind === "system" &&
			previous?.prompt &&
			prompt
		) {
			if (prompt.revision && prompt.revision !== previous.prompt.revision)
				return { classification: "sanctioned", kind: "system", reason: prompt.revision.reason };
			if (previous.prompt.lineage !== prompt.lineage)
				return {
					classification: "sanctioned",
					kind: "system",
					reason:
						prompt.lineage === "owner"
							? "the owner's run sends the owner's memory again"
							: "a run that carries a third party's words sends no owner memory",
				};
		}
		if (facts.requestOnlyProjectionReplacement === true && !reasoningChanged) {
			return {
				classification: "sanctioned",
				kind: "request-only-projection",
				reason: "the exact provider prefix differs only inside its replaceable request-only projection",
			};
		}
		if (facts.toolSchemaDisclosureExpansion === true && !reasoningChanged) {
			return {
				classification: "sanctioned",
				kind: "tool-schema-disclosure",
				reason: "deferred tool schemas were activated via tool_search",
			};
		}
		return rewritten
			? {
					classification: "unsanctioned",
					kind: facts.firstDivergentKind ?? "unknown",
					...(facts.firstDivergentIndex !== undefined ? { index: facts.firstDivergentIndex } : {}),
				}
			: { classification: "unsanctioned", kind: "reasoning", index: -1 };
	}
}
