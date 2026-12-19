/** Run a critical, tool-free project consultation on its own provider conversation and cached prefix. */
import { randomUUID } from "node:crypto";
import {
	type Api,
	type AssistantMessage,
	createEmptyUsage,
	type Message,
	type Model,
	type UserMessage,
} from "@caupulican/pi-ai";
import { assistantResultText } from "../../kernel/assistant-answer.ts";
import type { IsolatedCompletionOptions, IsolatedCompletionResult } from "../../kernel/isolated-completion.ts";
import { realPathIdentity } from "../../kernel/path-scope.ts";
import { estimateProviderRequestTokens } from "../../kernel/provider-request-estimator.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import { estimateReplyReserveTokens } from "../context/prompt-headroom.ts";
import {
	buildPeerReviewSystemPrompt,
	type PeerReviewLoopSummary,
	peerReviewRoundInstructions,
} from "../delegation/review-loop.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import { groundPeerFindings } from "./peer-review-context.ts";
import { type PeerReviewRequest, reportSchema } from "./peer-review-contract.ts";
import { parsePeerReviewReport } from "./peer-review-parse.ts";
import {
	describeConsultation,
	type PeerSessionBinding,
	type PeerSessionStore,
	type PeerSessionTurn,
} from "./peer-session-store.ts";

const systemPrompt = buildPeerReviewSystemPrompt(JSON.stringify(reportSchema));
const CITATION_POLICY = "verbatim";
const MAX_HISTORY_TOKENS = 24_000;
const MAX_REPLY_TOKENS = 8_192;

export function bindPeerSession(cwd: string, model: Model<Api>): PeerSessionBinding {
	return {
		partition: sha256Json([
			"peer-session-v1",
			realPathIdentity(cwd),
			model.provider,
			model.api,
			model.id,
			model.baseUrl,
			systemPrompt,
		]),
		attempt: randomUUID(),
	};
}

/** The caller's part of the review, in the same field order for the paid request and its replay identity. */
export function peerReviewMaterial(input: PeerReviewRequest) {
	return {
		stage: input.stage,
		objective: input.objective,
		artifact: input.artifact,
		evidence: input.evidence,
		...(input.newlyModifiedFiles?.length ? { newlyModifiedFiles: input.newlyModifiedFiles } : {}),
	};
}

export function peerSnapshot(input: PeerReviewRequest, objective: unknown, loop?: PeerReviewLoopSummary): string {
	return JSON.stringify({
		citationPolicy: CITATION_POLICY,
		roundGuidance: peerReviewRoundInstructions(loop),
		...peerReviewMaterial(input),
		rootObjective: objective,
	});
}

/** Never let a quotation from an older consultation ground today's finding. Recovery uses the identical rule. */
function assess(request: string, text: string, recovery = false) {
	if (text.length > 24_000) throw new Error("Peer review exceeds the bounded response limit");
	const report = parsePeerReviewReport(text, reportSchema);
	const input: unknown = JSON.parse(request);
	if (
		!isPlainRecord(input) ||
		typeof input.objective !== "string" ||
		typeof input.artifact !== "string" ||
		typeof input.evidence !== "string"
	)
		throw new Error("Malformed peer review snapshot.");
	const snapshot = { artifact: input.artifact, evidence: input.evidence };
	if (input.citationPolicy === CITATION_POLICY) return groundPeerFindings(report, snapshot);
	// Only unversioned, string-only exchanges saved before this policy may use the old quotation rules.
	if (
		!recovery ||
		input.citationPolicy !== undefined ||
		report.findings.some((finding) => Array.isArray(finding.evidence))
	)
		throw new Error("Unknown peer review citation policy.");
	const root =
		typeof input.rootObjective === "string" ? input.rootObjective : (JSON.stringify(input.rootObjective) ?? "");
	return groundPeerFindings(report, { ...snapshot, legacyObjectives: [input.objective, root] });
}

function prompt(request: string, timestamp: number): UserMessage {
	return { role: "user", content: [{ type: "text", text: request }], timestamp };
}

function answer(turn: PeerSessionTurn, model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: structuredClone(turn.answer),
		provider: model.provider,
		model: model.id,
		api: model.api,
		stopReason: "stop",
		timestamp: turn.timestamp,
		usage: createEmptyUsage(),
	};
}

/** Keep signed provider blocks for exact cache replay. Never retain diagnostics, tool arguments or unsigned thinking. */
function replayBlocks(result: IsolatedCompletionResult): PeerSessionTurn["answer"] {
	const last = result.messages?.at(-1);
	const blocks: PeerSessionTurn["answer"] = [];
	if (last?.role === "assistant" && assistantResultText(last) === result.text) {
		for (const part of last.content) {
			if (part.type === "text")
				blocks.push({
					type: "text",
					text: part.text,
					...(part.textSignature && { textSignature: part.textSignature }),
				});
			else if (part.type === "thinking" && part.thinkingSignature)
				blocks.push({
					type: "thinking",
					thinking: part.thinking,
					thinkingSignature: part.thinkingSignature,
					...(part.redacted && { redacted: true }),
				});
		}
	}
	return blocks.length ? blocks : [{ type: "text", text: result.text }];
}

/** Retain a contiguous suffix of whole exchanges. Never shorten the current evidence to make history fit. */
function recentHistory(
	turns: readonly PeerSessionTurn[],
	model: Model<Api>,
	message: UserMessage,
	maxTokens: number,
): Message[] {
	const reserve = estimateReplyReserveTokens({
		contextWindow: model.contextWindow,
		compactionReserveTokens: 0,
		maxOutputTokens: maxTokens,
	});
	const budget = Math.min(
		MAX_HISTORY_TOKENS,
		model.contextWindow - reserve - estimateProviderRequestTokens({ systemPrompt, messages: [message] }, model),
	);
	let history: Message[] = [];
	for (let i = turns.length - 1; i >= 0 && budget > 0; i--) {
		const turn = turns[i]!;
		const next = [prompt(turn.request, turn.timestamp), answer(turn, model), ...history];
		if (estimateProviderRequestTokens({ messages: next }, model) > budget) {
			if (history.length) break;
			// A large prior snapshot can still leave room for the reviewer's own conclusion.
			const { summary, verdict } = assess(turn.request, assistantResultText({ content: turn.answer })).report;
			const excerpt = [
				prompt("Historical consultation. Original evidence omitted for space.", turn.timestamp),
				answer({ ...turn, answer: [{ type: "text", text: JSON.stringify({ verdict, summary }) }] }, model),
			];
			if (estimateProviderRequestTokens({ messages: excerpt }, model) <= budget) history = excerpt;
			break;
		}
		history = next;
	}
	return history;
}

interface Consultation {
	reviewId: string;
	binding: PeerSessionBinding;
	request: string;
	model: Model<Api>;
	thinkingLevel: NonNullable<PeerReviewRequest["thinkingLevel"]>;
	signal?: AbortSignal;
	recheck(): Promise<void>;
	guard(): void;
	complete(options: IsolatedCompletionOptions): Promise<IsolatedCompletionResult>;
}

export function consultPeer(store: PeerSessionStore, call: Consultation) {
	const { model, request, signal, binding } = call;
	return store.use(binding, signal, async (lease) => {
		await call.recheck();
		const timestamp = Date.now();
		const message = prompt(request, timestamp);
		const maxTokens = Math.min(model.maxTokens, MAX_REPLY_TOKENS);
		const history = recentHistory(lease.turns, model, message, maxTokens);
		const result = await call.complete({
			model,
			thinkingLevel: call.thinkingLevel,
			signal,
			// Omit tools entirely so this remains a single tool-free provider turn.
			maxTokens,
			maxRetries: 0,
			cacheRetention: "short",
			laneKind: "peer-review",
			conversationId: `peer:${lease.id}`,
			promptCacheKey: `peer:${sha256Json([binding.partition, lease.id]).slice(0, 40)}`,
			systemPrompt,
			history,
			messages: [message],
			requestGuard: () => {
				call.guard();
				return undefined;
			},
			requestPreflight: async () => {
				await call.recheck();
				return undefined;
			},
		});
		if (result.stopReason !== "stop" || result.errorMessage)
			throw new Error(
				`Peer review incomplete (${result.stopReason})${result.errorMessage ? `: ${result.errorMessage.slice(0, 1000)}` : ""}`,
			);
		const grounded = assess(request, result.text);
		const turn: PeerSessionTurn = {
			attempt: binding.attempt,
			reviewId: call.reviewId,
			timestamp,
			request,
			answer: replayBlocks(result),
			historyTurns: history.length / 2,
			cacheReadTokens: result.usage.cacheRead,
		};
		const reviewerSession = describeConsultation(lease, turn);
		try {
			lease.append(turn);
			return { grounded, reviewerSession };
		} catch {
			// The branch journal must still receive the paid findings if its independent transcript write failed.
			return {
				grounded,
				reviewerSession,
				historyWarning:
					"The reviewer could not save this exchange. It will be missing from later consultations. Inspect the branch report before continuing.",
			};
		}
	});
}

export function recoveredAssessment(saved: NonNullable<ReturnType<PeerSessionStore["recover"]>>) {
	return assess(saved.turn.request, assistantResultText({ content: saved.turn.answer }), true);
}
