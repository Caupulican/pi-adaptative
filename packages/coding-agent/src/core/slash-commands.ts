import type { SourceInfo } from "./source-info.ts";

export type SlashCommandSource = "extension" | "prompt" | "skill";

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	sourceInfo: SourceInfo;
}

export interface BuiltinSlashCommand {
	name: string;
	/** Safe to execute locally while a foreground submission holds the session. Others require idle. */
	duringWork?: "local";
}

/**
 * Every built-in command, as a literal tuple so the command names survive as a union type: the interface text catalogue
 * is keyed by that union, which makes a command without owner-facing text a compile error.
 */
export const BUILTIN_SLASH_COMMANDS = [
	{ name: "settings" },
	{ name: "secrets" },
	{ name: "autonomy" },
	{ name: "status", duringWork: "local" },
	{ name: "plan", duringWork: "local" },
	{ name: "quiz", duringWork: "local" },
	{ name: "proactivity" },
	{ name: "verify" },
	{ name: "memory" },
	{ name: "knowledge" },
	{ name: "taste" },
	{ name: "edge" },
	{ name: "load" },
	{ name: "estop" },
	{ name: "models" },
	{ name: "fitness" },
	{ name: "context", duringWork: "local" },
	{ name: "sysprompt" },
	{ name: "soul" },
	{ name: "toolhealth", duringWork: "local" },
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
	{ name: "fast" },
	{ name: "ultrafast" },
	{ name: "profiles" },
	{ name: "scoped-models" },
	{ name: "export" },
	{ name: "import" },
	{ name: "share" },
	{ name: "copy", duringWork: "local" },
	{ name: "name" },
	{ name: "session", duringWork: "local" },
	{ name: "cost", duringWork: "local" },
	{ name: "usage", duringWork: "local" },
	{ name: "changelog", duringWork: "local" },
	{ name: "hotkeys", duringWork: "local" },
	{ name: "fork" },
	{ name: "clone" },
	{ name: "tree" },
	{ name: "trust" },
	{ name: "login" },
	{ name: "logout" },
	{ name: "new" },
	{ name: "compact" },
	{ name: "self-compact-info", duringWork: "local" },
	{ name: "self-compact-now" },
	{ name: "curate" },
	{ name: "resume" },
	{ name: "reload" },
	{ name: "exit" },
	{ name: "install-resources" },
	{ name: "config-backup" },
	{ name: "config-restore" },
	{ name: "quit" },
] as const satisfies ReadonlyArray<BuiltinSlashCommand>;

/** The name of every built-in command. */
export type BuiltinCommandName = (typeof BUILTIN_SLASH_COMMANDS)[number]["name"];
