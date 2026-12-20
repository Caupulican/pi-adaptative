/**
 * Native Layer 5 `cowork_window` tool: opens, focuses, inspects, requests review in, or closes
 * managed cowork diff/preview windows owned by the root session.
 */

import { resolve } from "node:path";
import { type Static, type TSchema, Type } from "typebox";
import type {
	CoworkReviewStatePort,
	CoworkSettings,
	CoworkWindowManagerPort,
	ManagedWindowHandle,
	ManagedWindowKind,
} from "../../kernel/cowork-contracts.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { operationJsonResult } from "../util/operation-result.ts";

export const COWORK_WINDOW_TOOL_NAME = "cowork_window";

const coworkWindowSchema = Type.Object(
	{
		action: Type.Union([
			Type.Literal("open_diff"),
			Type.Literal("open_preview"),
			Type.Literal("focus"),
			Type.Literal("status"),
			Type.Literal("request_review"),
			Type.Literal("close"),
		]),
		path: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 4096,
				description: "Repository or worktree directory path (defaults to session cwd).",
			}),
		),
		previewPath: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 4096,
				description: "For open_preview: repo-relative HTML/text file to display alongside the cowork bar.",
			}),
		),
		title: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
		reason: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
		agentId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	},
	{ additionalProperties: false },
);

type CoworkWindowInput = Static<typeof coworkWindowSchema>;

export interface CoworkWindowToolPort {
	windowManager: CoworkWindowManagerPort;
	reviewState: CoworkReviewStatePort;
	getCwd(): string;
	getSettings?: () => CoworkSettings;
	onReviewRequested?: (info: { path: string; reason?: string; agentId?: string; window: ManagedWindowHandle }) => void;
}

export function createCoworkWindowToolDefinition(port: CoworkWindowToolPort): ToolDefinition<TSchema> {
	return {
		name: COWORK_WINDOW_TOOL_NAME,
		label: "Cowork Window",
		description: "Manage the live cowork review window (lazygit diff pane or HTML preview bar).",
		promptSnippet: "Open, focus, inspect, or close the live cowork review window",
		neverDefer: true,
		parameters: coworkWindowSchema,
		async execute(_toolCallId, input: CoworkWindowInput, signal) {
			if (signal?.aborted) throw signal.reason;
			const targetPath = resolve(port.getCwd(), input.path ?? port.getCwd());
			const settings = port.getSettings?.();

			switch (input.action) {
				case "focus": {
					const kind: ManagedWindowKind = input.previewPath ? "preview" : "diff";
					const focused = await port.windowManager.focus(kind, targetPath);
					return operationJsonResult({ action: "focus", kind, path: targetPath, focused });
				}
				case "status": {
					return operationJsonResult({
						action: "status",
						settings: settings ?? null,
						...port.windowManager.status(),
						review: port.reviewState.snapshot(),
					});
				}
				case "open_diff":
				case "open_preview":
				case "request_review": {
					const preview = input.action === "open_preview";
					const window = await port.windowManager.open({
						kind: preview ? "preview" : "diff",
						repoOrWorktreePath: targetPath,
						previewPath: preview ? input.previewPath : undefined,
						title: input.title ?? (input.action === "request_review" ? "Pi Review Requested" : undefined),
						layout: settings?.layout,
						splitRatio: settings?.splitRatio,
						preferredBackend: preview ? "browser" : settings?.preferredBackend,
						agentId: input.agentId,
					});
					signal?.throwIfAborted();
					if (input.action !== "request_review") return operationJsonResult({ action: input.action, window });
					port.onReviewRequested?.({
						path: targetPath,
						...(input.reason ? { reason: input.reason } : {}),
						...(input.agentId ? { agentId: input.agentId } : {}),
						window,
					});
					return operationJsonResult({
						action: "request_review",
						reason: input.reason ?? null,
						window,
						review: port.reviewState.snapshot(),
					});
				}
				case "close": {
					if (input.path) {
						const { windows } = port.windowManager.status();
						const match = windows.find((w) => resolve(w.repoOrWorktreePath) === targetPath);
						const closed = match ? await port.windowManager.close(match.id) : false;
						return operationJsonResult({ action: "close", path: targetPath, closed });
					}
					await port.windowManager.closeAll();
					return operationJsonResult({ action: "close", closedAll: true });
				}
			}
		},
	};
}
