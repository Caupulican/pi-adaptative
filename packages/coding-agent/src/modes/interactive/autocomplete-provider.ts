/** Build editor completions from the current commands, models, templates and visible skills. */
import type { AutocompleteItem, AutocompleteProvider, SlashCommand } from "@caupulican/pi-tui";
import { CombinedAutocompleteProvider, fuzzyFilter } from "@caupulican/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { ExtensionRunner } from "../../core/extensions/index.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { formatModelRef } from "../../core/models/model-identity.ts";
import type { ModelRegistry } from "../../core/models/model-registry.ts";
import type { SessionManager } from "../../kernel/node.ts";
import { BUILTIN_SLASH_COMMANDS, BUILTIN_SLASH_COMMANDS_BY_NAME } from "../../kernel/slash-commands.ts";
import type { SourceInfo } from "../../kernel/source-info.ts";
import { catalogVisibilityLabel, createModelSearch } from "../../presentation/model-catalog.ts";
import { parseGitUrl } from "../../utils/git.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface AutocompleteProviderSettingsSource {
	getEnableSkillCommands(): boolean;
}

export interface AutocompleteProviderHost {
	readonly session: AgentSession;
	readonly settingsManager: Pick<AutocompleteProviderSettingsSource, "getEnableSkillCommands">;
	readonly sessionManager: Pick<SessionManager, "getCwd">;
	readonly modelRegistry: Pick<ModelRegistry, "getAvailable">;
	readonly extensionRunner: Pick<ExtensionRunner, "getRegisteredCommands">;
	readonly fdPath: string | undefined;
}

export function getAutocompleteSourceTag(sourceInfo?: SourceInfo): string | undefined {
	if (!sourceInfo) {
		return undefined;
	}

	const scopeWord = sourceInfo.scope === "user" ? "user" : sourceInfo.scope === "project" ? "project" : "temporary";
	const source = sourceInfo.source.trim();

	if (source === "auto" || source === "local" || source === "cli") {
		return scopeWord;
	}

	if (source.startsWith("npm:")) {
		return `${scopeWord}:${source}`;
	}

	const gitSource = parseGitUrl(source);
	if (gitSource) {
		const ref = gitSource.ref ? `@${gitSource.ref}` : "";
		return `${scopeWord}:git:${gitSource.host}/${gitSource.path}${ref}`;
	}

	return scopeWord;
}

export function prefixAutocompleteDescription(
	description: string | undefined,
	sourceInfo?: SourceInfo,
): string | undefined {
	const sourceTag = getAutocompleteSourceTag(sourceInfo);
	if (!sourceTag) {
		return description;
	}
	return description ? `[${sourceTag}] ${description}` : `[${sourceTag}]`;
}

export function createBaseAutocompleteProvider(host: AutocompleteProviderHost): AutocompleteProvider {
	// Define commands for autocomplete
	const commands = interfaceText().commands;
	const slashCommands: SlashCommand[] = BUILTIN_SLASH_COMMANDS.filter(
		(command) => !("hidden" in command && command.hidden),
	).map((command) => ({
		name: command.name,
		description: commands[command.name as keyof typeof commands],
	}));

	const modelCommand = slashCommands.find((command) => command.name === "model");
	if (modelCommand) {
		const searchModels = createModelSearch();
		modelCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
			// Get available models (scoped or from registry)
			const models =
				host.session.scopedModels.length > 0
					? host.session.scopedModels.map((s) => s.model)
					: host.modelRegistry.getAvailable({ includeHidden: true });

			const filtered = searchModels(models, prefix);
			if (filtered.length === 0) return null;

			return filtered.map((item) => ({
				value: formatModelRef(item),
				label: item.id,
				description: item.catalogHidden ? `${item.provider} · ${catalogVisibilityLabel(item)}` : item.provider,
			}));
		};
	}

	const thinkingCommand = slashCommands.find((command) => command.name === "thinking");
	if (thinkingCommand) {
		thinkingCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
			const levels = host.session.getAvailableThinkingLevels();
			if (levels.length === 0) return null;
			const items = levels.map((lvl) => ({
				value: lvl,
				label: lvl,
			}));
			const filtered = fuzzyFilter(items, prefix, (item) => item.label);
			if (filtered.length === 0) return null;
			return filtered.map((item) => ({
				value: item.value,
				label: item.label,
			}));
		};
	}

	// Convert prompt templates to SlashCommand format for autocomplete
	const templateCommands: SlashCommand[] = host.session.promptTemplates.map((cmd) => ({
		name: cmd.name,
		description: prefixAutocompleteDescription(cmd.description, cmd.sourceInfo),
		...(cmd.argumentHint && { argumentHint: cmd.argumentHint }),
	}));

	// Convert extension commands to SlashCommand format
	const extensionCommands: SlashCommand[] = host.extensionRunner
		.getRegisteredCommands()
		.filter((cmd) => !BUILTIN_SLASH_COMMANDS_BY_NAME.has(cmd.invocationName))
		.map((cmd) => ({
			name: cmd.invocationName,
			description: prefixAutocompleteDescription(cmd.description, cmd.sourceInfo),
			getArgumentCompletions: cmd.getArgumentCompletions,
		}));

	const skillCommandList = host.settingsManager.getEnableSkillCommands()
		? host.session.skillVault.getSkillsSnapshot().map((skill) => ({
				name: `skill:${skill.name}`,
				description: prefixAutocompleteDescription(skill.description, skill.sourceInfo),
			}))
		: [];

	return new CombinedAutocompleteProvider(
		[...slashCommands, ...templateCommands, ...extensionCommands, ...skillCommandList],
		host.sessionManager.getCwd(),
		host.fdPath,
	);
}
