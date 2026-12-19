/** Test-only OKF memory provider for legacy harness journeys after B1/B3 production retirement. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Type } from "typebox";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import type { MemoryLifecycleContext } from "../../../src/core/memory/memory-provider.ts";
import type { MemoryProviderContract, ToolDefinitionContract } from "../../../src/kernel/extension-contracts.ts";
import { sha256Hex } from "../../../src/kernel/utils/sha256.ts";

const MEMORY_TOOL_SCHEMA = Type.Object(
	{
		action: Type.Union([Type.Literal("add"), Type.Literal("list")]),
		target: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("memory")])),
		scope: Type.Optional(Type.String()),
		basis: Type.Optional(Type.String()),
		content: Type.Optional(Type.String()),
		evidence: Type.Optional(Type.Array(Type.Unknown())),
	},
	{ additionalProperties: false },
);

function readTextFile(path: string): string {
	return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function readCombinedMemory(agentDir: string): string {
	const parts: string[] = [];
	const memory = readTextFile(join(agentDir, "MEMORY.md")).trim();
	if (memory) parts.push(`## Memory (MEMORY.md)\n${memory}\n(Loaded from owner memory store.)`);
	const user = readTextFile(join(agentDir, "USER.md")).trim();
	if (user) parts.push(`## User (USER.md)\n${user}\n(Loaded from owner user profile.)`);
	return parts.join("\n\n");
}

function targetFile(agentDir: string, target: "user" | "memory"): string {
	return join(agentDir, target === "memory" ? "MEMORY.md" : "USER.md");
}

function extractQueryTokens(query: string): string[] {
	return [
		...new Set(
			query
				.toLowerCase()
				.split(/[^a-z0-9]+/u)
				.filter((token) => token.length >= 3),
		),
	];
}

export function createHarnessOkfMemoryProvider(session: AgentSession): MemoryProviderContract {
	let context: MemoryLifecycleContext | undefined;

	return {
		name: "file-store",
		egress: "local",
		isAvailable: () => true,
		getCapabilities: () => ({ surfaces: ["context", "tooling"] }),
		async initialize(_sessionId, ctx) {
			context = { ...ctx };
		},
		async shutdown() {
			context = undefined;
		},
		systemPromptBlockKey() {
			if (!context?.readsOwnerMemory) return "okf-fixture:none";
			return `okf-fixture:${sha256Hex(readCombinedMemory(context.agentDir)).slice(0, 16)}`;
		},
		systemPromptBlock() {
			if (!context?.readsOwnerMemory) return "";
			return readCombinedMemory(context.agentDir);
		},
		async prefetch(query: string): Promise<string> {
			if (!context?.readsOwnerMemory) return "";
			const tokens = extractQueryTokens(query);
			if (tokens.length === 0) return "";
			const combined = readCombinedMemory(context.agentDir);
			if (!combined) return "";
			const matches = combined
				.split(/\r?\n/u)
				.map((line) => line.trim())
				.filter((line) => line.length > 0 && tokens.some((token) => line.toLowerCase().includes(token)));
			return matches.join("\n");
		},
		getToolDefinitions(): ToolDefinitionContract[] {
			if (!context?.ownsMemoryWrites) return [];
			const agentDir = context.agentDir;
			const tool: ToolDefinitionContract = {
				name: "memory",
				label: "Memory",
				description: "Test fixture OKF memory tool for legacy harness journeys.",
				parameters: MEMORY_TOOL_SCHEMA,
				neverDefer: true,
				executionMode: "sequential",
				async execute(_toolCallId, params, signal) {
					signal?.throwIfAborted();
					const input = params as {
						action: "add" | "list";
						target?: "user" | "memory";
						content?: string;
					};
					const target = input.target === "memory" ? "memory" : "user";
					const file = targetFile(agentDir, target);
					if (input.action === "list") {
						const raw = readTextFile(file);
						const entries = raw
							.split(/\r?\n/u)
							.map((line) => line.trim())
							.filter((line) => line.length > 0);
						return {
							content: [{ type: "text", text: raw || "(empty)" }],
							details: { success: true, target, entries },
						};
					}
					const content = input.content?.trim() ?? "";
					if (!content) {
						return {
							content: [{ type: "text", text: "Memory content is required." }],
							details: { success: false, target },
							isError: true,
						};
					}
					if (target === "user") {
						await session.systemOneController?.assessReportingRequirement(content, signal);
					}
					const existing = readTextFile(file);
					const bullet = `- ${content}`;
					const alreadyPresent = existing
						.split(/\r?\n/u)
						.some((line) => line.trim() === bullet || line.trim() === content);
					if (!alreadyPresent) {
						mkdirSync(dirname(file), { recursive: true });
						const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
						writeFileSync(file, `${existing}${prefix}${bullet}\n`, "utf8");
					}
					return {
						content: [{ type: "text", text: JSON.stringify({ success: true, target, content }) }],
						details: { success: true, target, content },
					};
				},
			};
			return [tool];
		},
	};
}
