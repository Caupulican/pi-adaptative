// First content through stream completion, measured from the kernel's persisted worker responses.
import { nativeAgentIdForAttempt } from "../../packages/coding-agent/src/core/orchestration/attempt-agent-identity.ts";
import {
	isCanonicalIsoTimestamp,
	isPlainRecord,
	isPositiveSafeInteger,
} from "../../packages/coding-agent/src/core/util/value-guards.ts";

// Bound the whole settled trial, including empty metadata pages. Each inspection page is at most 128 KiB.
const MAX_PAGES = 64;
const PAGE_MESSAGES = 32;

// Generation can finish even if the parent must still resolve an edit or a blocker.
export function canMeasureWorkerGeneration(status) {
	return status === "completed" || status === "partial" || status === "blocked";
}

export function measureWorkerGeneration(lanes, state, models) {
	const evidence = {
		workerGenerationComplete: false,
		workerGenerationCalls: null,
		peakGeneratingWorkers: null,
		workerGenerationOverlapMs: null,
	};
	if (!isPlainRecord(state?.attempts) || state.retentionArchiveIds?.length || !Array.isArray(models)) return evidence;
	let expected = 0;
	for (const model of models) {
		if (typeof model?.role !== "string") return evidence;
		if (model.role !== "subagent") continue;
		if (!isPositiveSafeInteger(model.calls)) return evidence;
		expected += model.calls;
	}
	if (expected > MAX_PAGES * PAGE_MESSAGES) return evidence;
	const agents = new Map();
	let attempts = 0;
	for (const [id, attempt] of Object.entries(state.attempts)) {
		if (++attempts > expected || !id || id !== attempt?.attemptId || !canMeasureWorkerGeneration(attempt.status) ||
			typeof attempt.agentId !== "string" || !attempt.agentId || !isPlainRecord(attempt.dispatch) ||
			nativeAgentIdForAttempt(attempt) !== attempt.agentId ||
			(isPlainRecord(attempt.usageReceipts) && Object.keys(attempt.usageReceipts).length > 0) ||
			!isCanonicalIsoTimestamp(attempt.firstStartedAt) || !isCanonicalIsoTimestamp(attempt.updatedAt))
			return evidence;
		const start = Date.parse(attempt.firstStartedAt);
		const end = Date.parse(attempt.updatedAt);
		if (!isPositiveSafeInteger(start) || !isPositiveSafeInteger(end)) return evidence;
		const windows = agents.get(attempt.agentId) ?? [];
		windows.push({ start, end, seen: false });
		agents.set(attempt.agentId, windows);
	}
	const edges = [];
	let calls = 0;
	let pages = 0;
	for (const [agentId, windows] of agents) {
		windows.sort((a, b) => a.start - b.start);
		if (windows.some((w, i) => w.end < w.start || (i > 0 && w.start < windows[i - 1].end))) return evidence;
		let cursor = 0;
		let tag;
		let previousEnd = 0;
		let index = 0;
		for (;;) {
			if (++pages > MAX_PAGES) return evidence;
			let page;
			try {
				page = lanes.readWorkerAgentTranscript(agentId, { cursor, maxMessages: PAGE_MESSAGES });
			} catch {
				// An inaccessible transcript cannot establish a zero or a partial overlap.
				return evidence;
			}
			if (page?.agentId !== agentId || page.cursor !== cursor || page.omittedMessages !== 0 ||
				typeof page.cursorTag !== "string" || !page.cursorTag || typeof page.resumeTag !== "string" ||
				!page.resumeTag || (tag !== undefined && tag !== page.cursorTag) ||
				!Array.isArray(page.messages) || page.messages.length > PAGE_MESSAGES ||
				!Number.isSafeInteger(page.resumeCursor) || page.resumeCursor < cursor + page.messages.length)
				return evidence;
			for (const message of page.messages) {
				if (message?.role === "user" || message?.role === "toolResult") continue;
				if (message?.role !== "assistant" || !["stop", "toolUse"].includes(message.stopReason)) return evidence;
				const { firstTokenAt: start, streamEndAt: end } = message;
				if (!isPositiveSafeInteger(start) || !isPositiveSafeInteger(end) || end < start || start < previousEnd)
					return evidence;
				while (index < windows.length && end > windows[index].end) index++;
				if (index === windows.length || start < windows[index].start) return evidence;
				windows[index].seen = true;
				previousEnd = end;
				calls++;
				if (start < end) edges.push([start, 1], [end, -1]);
			}
			if (page.nextCursor === undefined) break;
			if (page.nextCursor !== page.resumeCursor || page.nextCursor <= cursor) return evidence;
			cursor = page.nextCursor;
			tag = page.resumeTag;
		}
		if (windows.some((w) => !w.seen)) return evidence;
	}
	if (calls !== expected) return evidence;
	// Per-agent calls are serial. Closing before opening at equal times prevents a phantom peak.
	edges.sort(([a, x], [b, y]) => a - b || x - y);
	let previous = 0;
	let active = 0;
	let peak = 0;
	let overlap = 0;
	for (const [time, change] of edges) {
		if (active >= 2) overlap += time - previous;
		active += change;
		peak = Math.max(peak, active);
		previous = time;
	}
	return { workerGenerationComplete: true, workerGenerationCalls: calls, peakGeneratingWorkers: peak, workerGenerationOverlapMs: overlap };
}
