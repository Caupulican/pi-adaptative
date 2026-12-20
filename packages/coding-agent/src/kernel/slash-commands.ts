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

export type SlashCommandConcurrency = "always" | "idle_only" | "steer";

export interface BuiltinSlashCommand {
	name: string;
	/** With arguments the same name can refer to an extension. */
	exact?: true;
	/** Hidden from public command catalogues and autocomplete. */
	hidden?: true;
	/** Whether the command can run while a foreground turn is live, requires idle, or steers. */
	concurrency: SlashCommandConcurrency | ((args: string) => SlashCommandConcurrency);
	/** Derived/kept for callers that still read `duringWork === "local"`. */
	duringWork?: "local";
}

export interface ForegroundTurnSessionLike {
	readonly isStreaming: boolean;
	readonly isCompacting: boolean;
	readonly isRetrying: boolean;
	getForegroundActivity?(): { epoch?: number };
}

/** Shared busy predicate for slash-command concurrency, floating overlays, and session-switching hotkeys. */
export function isForegroundTurnLive(session: ForegroundTurnSessionLike): boolean {
	return (
		session.isStreaming ||
		session.isCompacting ||
		session.isRetrying ||
		session.getForegroundActivity?.().epoch !== undefined
	);
}

/** Resolve a built-in command's effective concurrency policy for the given raw argument string. */
export function resolveSlashCommandConcurrency(cmd: BuiltinSlashCommand, args: string): SlashCommandConcurrency {
	if (typeof cmd.concurrency === "function") return cmd.concurrency(args);
	return cmd.concurrency;
}

const alwaysForArgs =
	(...allowed: string[]) =>
	(args: string): SlashCommandConcurrency => {
		const normalized = args.trim().replace(/\s+/g, " ");
		return allowed.includes(normalized) ? "always" : "idle_only";
	};

const goalConcurrency = (args: string): SlashCommandConcurrency => {
	const normalized = args.trim().replace(/\s+/g, " ");
	return /^(?:|status|resume|pause|complete|clear|close|cancel|reopen(?: \S+)?)$/.test(normalized)
		? "always"
		: "idle_only";
};

const autoLearnConcurrency = (args: string): SlashCommandConcurrency => {
	const normalized = args.trim().replace(/\s+/g, " ");
	if (["", "status", "agents-md", "agents-md review", "agents-md status"].includes(normalized)) return "always";
	return /^comparison [A-Za-z0-9._-]+ \d+$/.test(normalized) ? "always" : "idle_only";
};

/** Every built-in command, as a literal tuple so the command names survive as a union type: the interface text catalogue is keyed by that union, which makes a command without owner-facing text a compile error. */
export const BUILTIN_SLASH_COMMANDS = [
	{ name: "settings", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "secrets", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "autonomy", concurrency: alwaysForArgs("", "status", "diagnostics") },
	{ name: "status", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "plan", concurrency: "always", duringWork: "local" },
	{ name: "quiz", concurrency: "always", duringWork: "local" },
	{ name: "proactivity", concurrency: alwaysForArgs("", "status", "prefs") },
	{ name: "verify", concurrency: "always", duringWork: "local" },
	{ name: "memory", concurrency: "always", duringWork: "local" },
	{ name: "knowledge", concurrency: "always", duringWork: "local" },
	{ name: "taste", concurrency: "always", duringWork: "local" },
	{ name: "edge", concurrency: "always", duringWork: "local" },
	{ name: "load", concurrency: "always", duringWork: "local" },
	{ name: "estop", concurrency: "always", duringWork: "local" },
	{ name: "models", concurrency: alwaysForArgs("", "list") },
	{ name: "fitness", concurrency: "idle_only" },
	{ name: "context", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "sysprompt", concurrency: "idle_only" },
	{ name: "soul", concurrency: alwaysForArgs("show", "history") },
	{ name: "toolhealth", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "toolprobe", concurrency: "idle_only" },
	{ name: "toolrule-remove", concurrency: "idle_only" },
	{ name: "toolprotocol-reset", concurrency: "idle_only" },
	{ name: "auto-learn", concurrency: autoLearnConcurrency },
	{ name: "learn", concurrency: alwaysForArgs("", "status", "review") },
	{ name: "goal", concurrency: goalConcurrency },
	{ name: "goal-continue", concurrency: "idle_only" },
	{ name: "task", concurrency: alwaysForArgs("", "list", "all", "list all", "list --all") },
	{ name: "steps", concurrency: alwaysForArgs("", "list", "all", "list all", "list --all") },
	{ name: "chat", concurrency: "always", duringWork: "local" },
	{ name: "bot", concurrency: "always", duringWork: "local" },
	{ name: "lead", concurrency: "always", duringWork: "local" },
	{ name: "remote", concurrency: "always", duringWork: "local" },
	{ name: "bots", concurrency: "always", duringWork: "local" },
	{ name: "team", concurrency: "always", duringWork: "local" },
	{ name: "teams", concurrency: "always", duringWork: "local" },
	{ name: "verification", concurrency: "always", duringWork: "local" },
	{ name: "model", concurrency: "always", duringWork: "local" },
	{ name: "thinking", concurrency: "always", duringWork: "local" },
	{ name: "peer", concurrency: "always", duringWork: "local" },
	{ name: "advisor", concurrency: "always", duringWork: "local" },
	{ name: "daybreak", concurrency: alwaysForArgs("status") },
	{ name: "fast", concurrency: alwaysForArgs("status") },
	{ name: "ultrafast", concurrency: alwaysForArgs("status") },
	{ name: "profiles", concurrency: "idle_only" },
	{ name: "scoped-models", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "export", concurrency: "always", duringWork: "local" },
	{ name: "import", concurrency: "idle_only" },
	{ name: "share", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "copy", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "name", concurrency: "always", duringWork: "local" },
	{ name: "session", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "cost", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "usage", concurrency: "always", duringWork: "local" },
	{ name: "changelog", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "hotkeys", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "fork", concurrency: "idle_only" },
	{ name: "clone", concurrency: "idle_only" },
	{ name: "tree", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "trust", exact: true, concurrency: "idle_only" },
	{ name: "login", concurrency: "idle_only" },
	{ name: "logout", concurrency: "idle_only" },
	{ name: "new", concurrency: "idle_only" },
	{ name: "compact", concurrency: "idle_only" },
	{ name: "self-compact-info", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "self-compact-now", exact: true, concurrency: "idle_only" },
	{ name: "curate", concurrency: alwaysForArgs("") },
	{ name: "resume", exact: true, concurrency: "idle_only" },
	{ name: "reload", exact: true, concurrency: "idle_only" },
	{ name: "exit", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "install-resources", concurrency: "idle_only" },
	{ name: "config-backup", concurrency: "always", duringWork: "local" },
	{ name: "config-restore", concurrency: "idle_only" },
	{ name: "quit", exact: true, concurrency: "always", duringWork: "local" },
	{ name: "orchestrator", concurrency: "always", duringWork: "local" },
	{ name: "cowork", concurrency: "always", duringWork: "local" },
	{ name: "debug", exact: true, hidden: true, concurrency: "always", duringWork: "local" },
	{ name: "arminsayshi", hidden: true, concurrency: "always", duringWork: "local" },
	{ name: "dementedelves", hidden: true, concurrency: "always", duringWork: "local" },
] as const satisfies ReadonlyArray<BuiltinSlashCommand>;

/** The name of every public built-in command. */
export type BuiltinCommandName = Exclude<(typeof BUILTIN_SLASH_COMMANDS)[number], { hidden: true }>["name"];

/** Admission, completion and conflict diagnostics all use the same public command names. */
export const BUILTIN_SLASH_COMMANDS_BY_NAME: ReadonlyMap<string, BuiltinSlashCommand> = new Map(
	BUILTIN_SLASH_COMMANDS.map((command) => [command.name, command]),
);
