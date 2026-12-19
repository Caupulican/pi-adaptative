import type { GateOutcomeKind } from "../../kernel/autonomy-contracts.ts";
import { interfaceText } from "../../kernel/interface-text-port.ts";
import { getL2bRuntimePort, type SessionCostSummaryRef as SessionCostSummary } from "../../kernel/l2b-runtime-ports.ts";

export interface AutonomyStatusSnapshot {
	latestRoute?: { tier: string; reasonCode: string; risk?: string };
	latestGate?: { outcome: string; gate: string; reasonCode: string };
	costSummary?: SessionCostSummary;
	activeGoal?: { goalId: string; status: string; openRequirements?: number; stallTurns?: number };
	activeLaneCount?: number;
}

/**
 * One bounded entry in AgentSession's gate-outcome history (G8). Codes/ids only — never the gate's
 * human-facing `message`. The most recent entry is the tail; `at` is an ISO timestamp.
 */
export interface GateOutcomeHistoryEntry {
	outcome: GateOutcomeKind;
	gate: string;
	reasonCode: string;
	at: string;
}

export interface DiagnosticEntry {
	title: string;
	summary?: string;
	reasonCode?: string;
	metadata?: Record<string, unknown>;
}

export interface AutonomyDiagnosticSnapshot {
	routes?: readonly DiagnosticEntry[];
	gates?: readonly DiagnosticEntry[];
	costs?: readonly DiagnosticEntry[];
	research?: readonly DiagnosticEntry[];
	delegation?: readonly DiagnosticEntry[];
	learning?: readonly DiagnosticEntry[];
	goals?: readonly DiagnosticEntry[];
	processMemory?: readonly DiagnosticEntry[];
}

const REDACTED = "[REDACTED]";
const CIRCULAR = "[Circular]";
const MAX_STRING_LENGTH = 200;
const SENSITIVE_KEYS = ["token", "secret", "key", "credential", "password", "authorization"];
const SENSITIVE_VALUE_REGEX = /bearer\s+[\w\-._]+|api[-_]?key[-_]?[\w\-._]+|sk-[\w\-._]+/i;

function redactAndTruncateString(value: string): string {
	if (SENSITIVE_VALUE_REGEX.test(value)) return REDACTED;
	if (value.length <= MAX_STRING_LENGTH) return value;
	return `${value.slice(0, MAX_STRING_LENGTH - 1)}…`;
}

function isSensitiveKey(key: string): boolean {
	const lowerKey = key.toLowerCase();
	return SENSITIVE_KEYS.some((sensitiveKey) => lowerKey.includes(sensitiveKey));
}

function sanitizeMetadataValue(value: unknown, seen: WeakSet<object>): unknown {
	if (typeof value === "string") return redactAndTruncateString(value);
	if (typeof value !== "object" || value === null) return value;
	if (seen.has(value)) return CIRCULAR;
	if (Array.isArray(value)) {
		seen.add(value);
		return value.map((item) => sanitizeMetadataValue(item, seen));
	}
	return sanitizeMetadata(value as Record<string, unknown>, seen);
}

function sanitizeMetadata(
	obj: Record<string, unknown>,
	seen: WeakSet<object> = new WeakSet(),
): Record<string, unknown> {
	if (seen.has(obj)) return { value: CIRCULAR };
	seen.add(obj);
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(obj)) {
		result[key] = isSensitiveKey(key) ? REDACTED : sanitizeMetadataValue(value, seen);
	}
	return result;
}

export function formatAutonomyStatus(args: AutonomyStatusSnapshot): string {
	const parts: string[] = [];

	if (args.latestRoute) {
		const risk = args.latestRoute.risk ? ` (${redactAndTruncateString(args.latestRoute.risk)})` : "";
		parts.push(
			`Route: ${redactAndTruncateString(args.latestRoute.tier)}${risk} - ${redactAndTruncateString(args.latestRoute.reasonCode)}`,
		);
	}

	if (args.latestGate) {
		parts.push(
			`Gate: ${redactAndTruncateString(args.latestGate.gate)} = ${redactAndTruncateString(args.latestGate.outcome)} (${redactAndTruncateString(args.latestGate.reasonCode)})`,
		);
	}

	if (args.costSummary) {
		parts.push(`Costs: ${getL2bRuntimePort().formatStatusCostSummary(args.costSummary)}`);
	}

	if (args.activeGoal) {
		parts.push(`Goal: ${redactAndTruncateString(args.activeGoal.status)}`);
	}

	if (args.activeLaneCount !== undefined) {
		parts.push(`Lanes: ${args.activeLaneCount}`);
	}

	if (parts.length === 0) return "Autonomy: idle";
	return parts.join(" | ");
}

function formatDiagnosticSection(name: string, entries?: readonly DiagnosticEntry[]): string | undefined {
	const words = interfaceText().autonomyCommands.diagnostics;
	if (!entries || entries.length === 0) return undefined;

	const lines: string[] = [words.section(name)];
	for (const entry of entries) {
		let header = `- ${redactAndTruncateString(entry.title)}`;
		if (entry.reasonCode) header += ` [${redactAndTruncateString(entry.reasonCode)}]`;
		lines.push(header);

		if (entry.summary) {
			lines.push(words.summary(redactAndTruncateString(entry.summary)));
		}

		if (entry.metadata) {
			lines.push(words.metadata(JSON.stringify(sanitizeMetadata(entry.metadata))));
		}
	}
	return lines.join("\n");
}

export function formatAutonomyDiagnostics(args: AutonomyDiagnosticSnapshot): string {
	const words = interfaceText().autonomyCommands.diagnostics;
	const sections = [
		formatDiagnosticSection(words.routes, args.routes),
		formatDiagnosticSection(words.gates, args.gates),
		formatDiagnosticSection(words.costs, args.costs),
		formatDiagnosticSection(words.research, args.research),
		formatDiagnosticSection(words.delegation, args.delegation),
		formatDiagnosticSection(words.learning, args.learning),
		formatDiagnosticSection(words.goals, args.goals),
		formatDiagnosticSection(words.processMemory, args.processMemory),
	].filter((section): section is string => Boolean(section));

	if (sections.length === 0) return words.none;
	return sections.join("\n\n");
}
