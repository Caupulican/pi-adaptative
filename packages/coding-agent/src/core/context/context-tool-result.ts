import type { ToolResultMessage } from "@caupulican/pi-ai";
import { isImmutableHistoryMessage } from "../../kernel/message-revision.ts";
import { CURATION_RELEVANCE_CONTENT_MAX_CHARS } from "./brain-curator.ts";
import { sliceContextVisibilityExcerpt } from "./context-query-visibility.ts";
import { textBlockParts } from "./message-text.ts";
import { formatArtifactNotice } from "./tool-output-packer.ts";

export const MAX_TOOL_RESULT_ARTIFACT_IDS = 8;

export function getToolResultArtifactId(details: unknown): string | undefined {
	if (typeof details !== "object" || details === null) return undefined;
	const artifactId = (details as { artifactId?: unknown }).artifactId;
	return typeof artifactId === "string" ? artifactId : undefined;
}

/** All packed artifacts cited by one tool result. A singular artifact may also cover the entire result. */
export function getToolResultArtifactIds(details: unknown): readonly string[] {
	const primary = getToolResultArtifactId(details);
	if (typeof details !== "object" || details === null) return [];
	const others = (details as { artifactIds?: unknown }).artifactIds;
	if (!Array.isArray(others)) return primary ? [primary] : [];
	return [
		...new Set([
			...(primary ? [primary] : []),
			...others.slice(0, MAX_TOOL_RESULT_ARTIFACT_IDS).filter((id): id is string => typeof id === "string"),
		]),
	].slice(0, MAX_TOOL_RESULT_ARTIFACT_IDS);
}

/** Keep webfetch batch members whose exact response is only in the original result. */
export function uncoveredToolResultBlocks(
	message: ToolResultMessage,
	artifactIds: readonly string[],
): ToolResultMessage["content"] {
	if (message.toolName !== "webfetch") return [];
	const details = message.details as { items?: unknown; piToolResultDetailsTruncated?: unknown } | undefined;
	const items = details?.items;
	// Retention keeps the handles, while the original content is needed if the item mapping was dropped.
	if (!Array.isArray(items)) return details?.piToolResultDetailsTruncated === true ? message.content : [];
	if (message.content.length !== items.length) return message.content;
	return message.content.filter((block, index) => {
		const id = getToolResultArtifactId(items[index]);
		return (
			!id || !artifactIds.includes(id) || block.type !== "text" || !block.text.includes(formatArtifactNotice(id))
		);
	});
}

export function getToolResultText(message: ToolResultMessage): string {
	return textBlockParts(message.content).join("\n");
}

interface ToolResultPolicyText {
	readonly originalChars: number;
	readonly excerpt: string;
}

const policyTextByMessage = new WeakMap<ToolResultMessage, ToolResultPolicyText>();

/** Match the joined text without allocating a second copy of a multi-block tool result. */
export function measureToolResultText(message: ToolResultMessage) {
	const parts = textBlockParts(message.content);
	const separators = Math.max(0, parts.length - 1);
	let originalChars = separators;
	for (let index = 0; index < parts.length; index++) {
		const part = parts[index]!;
		// Match Array.join conversion even for malformed extension content.
		const text = typeof part === "string" ? part : [part].join("");
		parts[index] = text;
		originalChars += text.length;
	}
	return { parts, originalChars, separators };
}

/** Measure the joined text and retain only the bounded evidence that curation actually reads. */
export function getToolResultPolicyText(message: ToolResultMessage): ToolResultPolicyText {
	const cached = policyTextByMessage.get(message);
	if (cached) return cached;
	const { parts, originalChars } = measureToolResultText(message);
	const excerpt = sliceContextVisibilityExcerpt(originalChars, CURATION_RELEVANCE_CONTENT_MAX_CHARS, (start, end) => {
		const chunks: string[] = [];
		let offset = 0;
		for (const part of parts) {
			if (offset >= end) break;
			const partEnd = offset + part.length;
			if (partEnd > start) chunks.push(part.slice(Math.max(0, start - offset), end - offset));
			if (partEnd >= start && partEnd < end && partEnd < originalChars) chunks.push("\n");
			offset = partEnd + 1;
		}
		return chunks.join("");
	});
	const measured = { originalChars, excerpt };
	if (isImmutableHistoryMessage(message)) policyTextByMessage.set(message, Object.freeze(measured));
	return measured;
}

export function isPromptPolicyEnforced(details: unknown): boolean {
	if (typeof details !== "object" || details === null) return false;
	return (details as { promptPolicy?: { enforced?: unknown } }).promptPolicy?.enforced === true;
}
