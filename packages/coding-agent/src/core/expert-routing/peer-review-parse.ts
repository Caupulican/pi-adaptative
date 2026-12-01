/**
 * Pure parsing and schema-normalization helpers for peer review responses: strips markdown code
 * fences, extracts balanced JSON objects from noisy model output, prunes harmless extra keys to
 * match the contract schema, and validates verdict-to-evidence consistency.
 */

import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stripMarkdownFence(raw: string): string {
	const trimmed = raw.trim();
	const multiline = trimmed.match(/^```(?:[a-zA-Z0-9_-]+)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/);
	if (multiline?.[1] !== undefined) return multiline[1].trim();
	const inline = trimmed.match(/^```(?:[a-zA-Z0-9_-]+)?\s*([\s\S]*?)\s*```$/);
	return inline?.[1] !== undefined ? inline[1].trim() : trimmed;
}

function collectBalancedJsonObjects(text: string): unknown[] {
	const spans: [number, number][] = [];
	const openStack: number[] = [];
	let inString = false;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
		} else if (ch === "{") {
			openStack.push(i);
		} else if (ch === "}" && openStack.length > 0) {
			spans.push([openStack.pop()!, i]);
		}
	}
	spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
	const parsed: unknown[] = [];
	let skipUntil = -1;
	for (const [start, end] of spans) {
		if (start <= skipUntil) continue;
		try {
			parsed.push(JSON.parse(text.slice(start, end + 1)));
			skipUntil = end;
		} catch {
			// Skip non-JSON brace spans without re-scanning text.
		}
	}
	return parsed;
}

function pruneToSchema(value: unknown, nodeSchema: unknown): unknown {
	if (!isPlainRecord(nodeSchema)) return value;
	if (nodeSchema.type === "object" && isPlainRecord(nodeSchema.properties)) {
		if (!isPlainRecord(value)) return value;
		const properties = nodeSchema.properties;
		const pruned: Record<string, unknown> = {};
		for (const key of Object.keys(properties)) {
			if (!Object.hasOwn(value, key)) continue;
			pruned[key] = pruneToSchema(value[key], properties[key]);
		}
		if (nodeSchema.additionalProperties !== false) {
			for (const key of Object.keys(value)) {
				if (!Object.hasOwn(pruned, key)) pruned[key] = value[key];
			}
		}
		return pruned;
	}
	if (nodeSchema.type === "array" && isPlainRecord(nodeSchema.items)) {
		if (!Array.isArray(value)) return value;
		const itemSchema = nodeSchema.items;
		return value.map((item) => pruneToSchema(item, itemSchema));
	}
	return value;
}

function validateReportCandidate<T extends TSchema>(
	candidate: unknown,
	schema: T,
): { ok: true; value: Static<T> } | { ok: false; error: Error } {
	const report = pruneToSchema(candidate, schema);
	if (!Value.Check(schema, report)) {
		return { ok: false, error: new Error("Peer review response does not match the evidence contract") };
	}
	if (isPlainRecord(report)) {
		const verdict = report.verdict;
		const findings = Array.isArray(report.findings) ? report.findings : [];
		const limitations = Array.isArray(report.limitations) ? report.limitations : [];
		if (
			(verdict === "findings" && findings.length === 0) ||
			(verdict === "no_findings" && findings.length !== 0) ||
			(verdict === "insufficient_evidence" && limitations.length === 0)
		) {
			return { ok: false, error: new Error("Peer review verdict contradicts its evidence") };
		}
	}
	return { ok: true, value: report as Static<T> };
}

/**
 * Parse a peer reviewer's raw text into a contract-validated report, tolerating surrounding markdown
 * fences, wrapper prose, and harmless extra object properties while keeping required fields, enums,
 * bounds, and verdict-to-evidence invariants strict.
 */
export function parsePeerReviewReport<T extends TSchema>(rawText: string, schema: T): Static<T> {
	const stripped = stripMarkdownFence(rawText);
	try {
		const direct = JSON.parse(stripped);
		const validated = validateReportCandidate(direct, schema);
		if (!validated.ok) throw validated.error;
		return validated.value;
	} catch (error) {
		if (
			error instanceof Error &&
			(error.message === "Peer review response does not match the evidence contract" ||
				error.message === "Peer review verdict contradicts its evidence")
		) {
			throw error;
		}
	}
	const candidates = collectBalancedJsonObjects(stripped);
	if (candidates.length === 0) {
		throw new Error("Peer review response is not valid JSON");
	}
	const valid: Static<T>[] = [];
	let lastError: Error | undefined;
	for (const candidate of candidates) {
		const validated = validateReportCandidate(candidate, schema);
		if (validated.ok) valid.push(validated.value);
		else lastError = validated.error;
	}
	if (valid.length === 1) return valid[0]!;
	if (valid.length > 1) {
		throw new Error("Peer review response contains multiple peer review reports");
	}
	throw lastError ?? new Error("Peer review response does not match the evidence contract");
}
