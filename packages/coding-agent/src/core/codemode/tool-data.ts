/** Structured, bounded data from admitted native tool results. */
import { utf8PrefixByBytes } from "../../kernel/utils/bounded-value.ts";
import { isPlainRecord } from "../util/value-guards.ts";

const FIELDS: Readonly<Record<string, readonly string[]>> = Object.assign(Object.create(null), {
	read: ["sourceLines", "nextOffset", "lineWindow", "directory", "outline", "encoding", "truncated"],
	grep: ["matchLimitReached", "linesTruncated", "artifactId"],
	find: ["resultLimitReached", "artifactId"],
	ls: ["entryLimitReached"],
	bash: ["exitCode", "signal", "timedOut", "displayTruncated"],
	powershell: ["exitCode", "signal", "timedOut", "displayTruncated"],
	python: ["exitCode", "signal", "timedOut", "mode"],
	webfetch: [
		"url",
		"contentType",
		"bytes",
		"truncated",
		"artifactId",
		"artifactIds",
		"items",
		"nextCursor",
		"totalChars",
	],
	web_search: ["results", "failures", "artifactId", "truncated"],
	worktree_sync: ["code", "action", "laneKey", "epoch", "mainSha", "gate", "truncated", "exitCode"],
	delegate: [
		"started",
		"agentId",
		"agentIds",
		"laneId",
		"status",
		"workerWait",
		"accepted",
		"queued",
		"fanout",
		"summary",
		"reasonCode",
	],
	assign: [
		"started",
		"laneId",
		"agentIds",
		"fanout",
		"reasonCode",
		"ok",
		"status",
		"workerWait",
		"agentId",
		"taskId",
		"id",
		"queued",
		"err",
		"result",
		"worker",
		"outcome",
		"assignmentId",
	],
});

const LINE_OUTPUT_TOOLS = new Set(["read", "grep", "find", "ls"]);

export function hasStructuredToolData(tool: string): boolean {
	return Object.hasOwn(FIELDS, tool);
}

/** Copy bounded runner metadata and visible lines. Accessors and runtime objects do not cross the bridge. */
export function projectToolData(tool: string, details: unknown, text?: string): Record<string, unknown> | undefined {
	const fields = FIELDS[tool];
	if (!fields) return undefined;
	const out: Record<string, unknown> = Object.create(null);
	let remaining = 160;
	let bytes = 16 * 1024;
	const copy = (value: unknown, depth: number): unknown => {
		if (remaining-- <= 0 || depth > 5 || bytes <= 0) return undefined;
		if (value === null || typeof value === "boolean") return value;
		if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
		if (typeof value === "string") {
			const text = utf8PrefixByBytes(value, Math.min(bytes, 2048));
			bytes -= Buffer.byteLength(text);
			return text;
		}
		if (Array.isArray(value)) {
			return Object.freeze(
				Array.from({ length: Math.min(value.length, 24) }, (_, index) => {
					const field = Object.getOwnPropertyDescriptor(value, index);
					return field && "value" in field ? copy(field.value, depth + 1) : undefined;
				}),
			);
		}
		if (!isPlainRecord(value)) return undefined;
		const record: Record<string, unknown> = Object.create(null);
		for (const key in value) {
			if (remaining <= 0 || bytes <= 0) break;
			if (
				!Object.hasOwn(value, key) ||
				!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/u.test(key) ||
				key === "__proto__" ||
				key === "constructor" ||
				key === "prototype"
			)
				continue;
			const field = Object.getOwnPropertyDescriptor(value, key);
			if (field && "value" in field) record[key] = copy(field.value, depth + 1);
		}
		return Object.freeze(record);
	};
	if (isPlainRecord(details)) {
		for (const key of fields) {
			const field = Object.getOwnPropertyDescriptor(details, key);
			if (field && "value" in field) out[key] = copy(field.value, 0);
		}
	}
	if (text !== undefined && LINE_OUTPUT_TOOLS.has(tool)) {
		const excerpt = utf8PrefixByBytes(text.slice(0, 8192), 8192);
		const lines = excerpt.split(/\r?\n/u);
		out.lines = Object.freeze(lines.slice(0, 128));
		out.linesClipped = lines.length > 128 || excerpt.length !== text.length;
	}
	return Object.freeze(out);
}
