/** Captures the Codex request's tool definitions and owns its native search declarations. */
import type { Tool as OpenAITool } from "openai/resources/responses/responses.js";
import {
	harnessDeferredToolNames,
	planToolSchemaDisclosure,
	snapshotToolSchema,
	supportsToolSchemaDisclosure,
	TOOL_SCHEMA_SEARCH_NAME,
	type ToolSchemaDisclosurePlan,
} from "../tool-schema-disclosure.ts";
import type { Model, Tool } from "../types.ts";
import { groupCodexResponsesLiteTools } from "./openai-codex-lite-input.ts";
import { convertResponsesTools, createOpenAIResponsesToolNameMap } from "./openai-responses-shared.ts";

export interface CodexToolSurface {
	readonly tools: Tool[] | undefined;
	readonly toolNameMap: ReturnType<typeof createOpenAIResponsesToolNameMap>;
	readonly toolSearch: ToolSchemaDisclosurePlan | undefined;
}

/** Capture definitions before asynchronous transport setup so reloads cannot change a request's search results. */
export function captureCodexToolSurface(
	model: Model<"openai-codex-responses">,
	source: readonly Tool[] | undefined,
): CodexToolSurface {
	const tools = source?.map(snapshotToolSchema);
	// Harness-disclosed catalogs are marked by identity. Check the source before its copy loses that mark.
	const search = source?.find((tool) => tool.name === TOOL_SCHEMA_SEARCH_NAME);
	const plan =
		tools && search && !harnessDeferredToolNames(search) && supportsToolSchemaDisclosure(model)
			? planToolSchemaDisclosure(model, tools)
			: undefined;
	return {
		tools,
		toolNameMap: createOpenAIResponsesToolNameMap(tools ?? []),
		// Harness disclosure and eager catalogs already contain their executable function surface.
		toolSearch: plan?.mode === "native" ? plan : undefined,
	};
}

/** Native search sends residents plus the search spec. Group functions for Lite after filtering. */
export function convertCodexTools({ tools, toolNameMap, toolSearch }: CodexToolSurface, lite: boolean): OpenAITool[] {
	const searchTools: OpenAITool[] = [];
	const functions: Tool[] = [];
	for (const tool of tools ?? []) {
		if (toolSearch && tool.name === TOOL_SCHEMA_SEARCH_NAME) {
			searchTools.push({
				type: "tool_search",
				execution: "client",
				description: tool.description,
				parameters: tool.parameters,
			});
		} else if (!toolSearch || toolSearch.eagerToolNames.has(tool.name)) {
			functions.push(tool);
		}
	}
	const converted = convertResponsesTools(functions, { strict: lite ? false : null, toolNameMap });
	const declarations = lite ? groupCodexResponsesLiteTools(converted) : converted;
	return searchTools.length ? [...declarations, ...searchTools] : declarations;
}
