import type { SourceInfo } from "./source-info.ts";

export type SlashCommandSource = "extension" | "prompt" | "skill";

export interface SlashCommandInfo {
	/** Invocation name without the leading slash, including any conflict suffix. */
	name: string;
	description?: string;
	source: SlashCommandSource;
	sourceInfo: SourceInfo;
}

type CommandResource = Omit<SlashCommandInfo, "source">;

export interface SlashCommandResources {
	readonly promptTemplates: readonly CommandResource[];
	readonly skillVault: { getSkillsSnapshot(): readonly CommandResource[] };
}

/** Commands available via prompt, in the order shared by the extension API and RPC. */
export function listSlashCommands(
	extensions: readonly (CommandResource & { invocationName: string })[],
	resources: SlashCommandResources,
): SlashCommandInfo[] {
	const commands: SlashCommandInfo[] = [];
	for (const { invocationName: name, description, sourceInfo } of extensions) {
		commands.push({ name, description, source: "extension", sourceInfo });
	}
	for (const { name, description, sourceInfo } of resources.promptTemplates) {
		commands.push({ name, description, source: "prompt", sourceInfo });
	}
	for (const { name, description, sourceInfo } of resources.skillVault.getSkillsSnapshot()) {
		commands.push({ name: `skill:${name}`, description, source: "skill", sourceInfo });
	}
	return commands;
}

/** Split once at the first ASCII space. The handler owns any further trimming. */
export function parseSlashCommand(text: string): { name: string; args: string } | undefined {
	if (!text.startsWith("/")) return;
	const space = text.indexOf(" ");
	return space < 0 ? { name: text.slice(1), args: "" } : { name: text.slice(1, space), args: text.slice(space + 1) };
}

export interface BuiltinSlashCommand {
	name: string;
	/** With arguments the same name can refer to an extension. */
	exact?: true;
	/** Safe to execute locally while a foreground submission holds the session. Others require idle. */
	duringWork?: "local";
}

/**
 * Every built-in command, as a literal tuple so the command names survive as a union type: the interface text catalogue
 * is keyed by that union, which makes a command without owner-facing text a compile error.
 */
export const BUILTIN_SLASH_COMMANDS = [
	{ name: "settings", exact: true },
	{ name: "secrets", exact: true },
	{ name: "autonomy" },
	{ name: "status", exact: true, duringWork: "local" },
	{ name: "plan", duringWork: "local" },
	{ name: "quiz", duringWork: "local" },
	{ name: "proactivity" },
	{ name: "verify", duringWork: "local" },
	{ name: "memory", duringWork: "local" },
	{ name: "knowledge", duringWork: "local" },
	{ name: "taste", duringWork: "local" },
	{ name: "edge", duringWork: "local" },
	{ name: "load", duringWork: "local" },
	{ name: "estop", duringWork: "local" },
	{ name: "models" },
	{ name: "fitness" },
	{ name: "context", exact: true, duringWork: "local" },
	{ name: "sysprompt" },
	{ name: "soul" },
	{ name: "toolhealth", exact: true, duringWork: "local" },
	{ name: "toolprobe" },
	{ name: "toolrule-remove" },
	{ name: "toolprotocol-reset" },
	{ name: "auto-learn" },
	{ name: "learn" },
	{ name: "goal" },
	{ name: "goal-continue" },
	{ name: "task" },
	{ name: "steps" },
	{ name: "chat", duringWork: "local" },
	{ name: "bot", duringWork: "local" },
	{ name: "lead", duringWork: "local" },
	{ name: "remote", duringWork: "local" },
	{ name: "bots", duringWork: "local" },
	{ name: "team", duringWork: "local" },
	{ name: "teams", duringWork: "local" },
	{ name: "verification", duringWork: "local" },
	{ name: "model" },
	{ name: "thinking" },
	{ name: "peer", duringWork: "local" },
	{ name: "advisor", duringWork: "local" },
	{ name: "daybreak" },
	{ name: "fast" },
	{ name: "ultrafast" },
	{ name: "profiles" },
	{ name: "scoped-models", exact: true },
	{ name: "export" },
	{ name: "import" },
	{ name: "share", exact: true },
	{ name: "copy", exact: true, duringWork: "local" },
	{ name: "name" },
	{ name: "session", exact: true, duringWork: "local" },
	{ name: "cost", exact: true, duringWork: "local" },
	{ name: "usage", duringWork: "local" },
	{ name: "changelog", exact: true, duringWork: "local" },
	{ name: "hotkeys", exact: true, duringWork: "local" },
	{ name: "fork" },
	{ name: "clone" },
	{ name: "tree", exact: true },
	{ name: "trust", exact: true },
	{ name: "login" },
	{ name: "logout" },
	{ name: "new" },
	{ name: "compact" },
	{ name: "self-compact-info", exact: true, duringWork: "local" },
	{ name: "self-compact-now", exact: true },
	{ name: "curate" },
	{ name: "resume", exact: true },
	{ name: "reload", exact: true },
	{ name: "exit", exact: true, duringWork: "local" },
	{ name: "install-resources" },
	{ name: "config-backup" },
	{ name: "config-restore" },
	{ name: "quit", exact: true, duringWork: "local" },
] as const satisfies ReadonlyArray<BuiltinSlashCommand>;

/** The name of every built-in command. */
export type BuiltinCommandName = (typeof BUILTIN_SLASH_COMMANDS)[number]["name"];

/** Admission, completion and conflict diagnostics all use the same public command names. */
export const BUILTIN_SLASH_COMMANDS_BY_NAME: ReadonlyMap<string, BuiltinSlashCommand> = new Map(
	BUILTIN_SLASH_COMMANDS.map((command) => [command.name, command]),
);
