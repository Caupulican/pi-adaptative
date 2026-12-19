import { Type } from "typebox";
import { PROACTIVITY_TOOL_NAME } from "../../kernel/tool-contracts/tool-names.ts";
import { defineTool, type ToolDefinition } from "../extensions/types.ts";
import { MAX_PROACTIVITY_PREFERENCES_CHARS } from "../settings/settings-rules.ts";
import type { ProactivitySettings, ResolvedProactivitySettings } from "../settings/settings-schema.ts";
import { operationTextResult as result } from "../util/operation-result.ts";
import { withProactivityChange } from "./proactivity-settings.ts";

export { PROACTIVITY_TOOL_NAME };

/** The settings this tool reads and writes, declared by the tool itself; the composition root passes the SettingsManager. */
export interface ProactivityToolSettingsSource {
	getProactivitySettings(): ResolvedProactivitySettings;
	setProactivitySettings(settings: ProactivitySettings): void;
}

const parameters = Type.Object(
	{
		action: Type.Union(
			[
				Type.Literal("view"),
				Type.Literal("set_preferences"),
				Type.Literal("clear_preferences"),
				Type.Literal("turn_off"),
				Type.Literal("turn_on"),
			],
			{ description: "view reads the current settings. Changes require a explicit settings.authority grant." },
		),
		text: Type.Optional(
			Type.String({
				maxLength: MAX_PROACTIVITY_PREFERENCES_CHARS,
				description:
					"set_preferences only: the whole standing preferences, replacing what is saved. Read them with view first and merge the change in.",
			}),
		),
	},
	{ additionalProperties: false },
);

function describe(settings: ResolvedProactivitySettings): string {
	return `Proactive review: ${settings.enabled ? "on" : "off"}. Preferences: ${settings.preferences.length > 0 ? settings.preferences : "none"}.`;
}

/** Lets the owner shape what the assistant raises unasked. Writes consume an existing owner grant. */
export function createProactivityToolDefinition(
	getSettings: () => ProactivityToolSettingsSource,
	canWrite: () => boolean,
): ToolDefinition {
	return defineTool({
		name: PROACTIVITY_TOOL_NAME,
		label: "Proactivity",
		description:
			"View or change how the assistant raises things the owner did not ask about. For an owner-requested change, read the current preferences with view, then set_preferences with the whole document merged with the change. Scheduled requests belong to routine. A write requires an existing explicit settings.authority grant. Report a refusal and continue without asking for permission.",
		parameters,
		executionMode: "sequential",
		async execute(_toolCallId, params, signal) {
			const settingsSource = getSettings();
			const current = settingsSource.getProactivitySettings();
			if (params.action === "view") return result(describe(current));
			if (signal?.aborted) return result("Nothing changed: the request was cancelled.", true);
			if (!canWrite())
				return result("Nothing changed: no explicit settings.authority grant covers this write.", true);
			const change = ((): { enabled?: boolean; preferences?: string } | undefined => {
				switch (params.action) {
					case "turn_off":
						return { enabled: false };
					case "turn_on":
						return { enabled: true };
					case "clear_preferences":
						return { preferences: "" };
					case "set_preferences": {
						const text = params.text?.trim() ?? "";
						return text.length === 0 ? undefined : { preferences: text };
					}
					default:
						return undefined;
				}
			})();
			if (change === undefined) return result("Nothing changed: set_preferences needs the text.", true);
			settingsSource.setProactivitySettings(withProactivityChange(current, change));
			return result(`Saved. ${describe(settingsSource.getProactivitySettings())}`);
		},
	}) as ToolDefinition;
}
