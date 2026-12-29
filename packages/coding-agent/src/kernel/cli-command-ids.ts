/**
 * Dependency-free subcommand literals dispatched directly by the CLI shim before loading the session program.
 */
export const BOT_DAEMON_COMMAND = "--bot-daemon";
export const CI_STATUS_COMMAND = "--ci-status";
export const DECISIONS_COMMAND = "decisions";
/** First arguments handled by their own command parser rather than the session parser or session help. */
export const CLI_COMMAND_ARGUMENTS = new Set([
	"install",
	"remove",
	"uninstall",
	"update",
	"list",
	"config",
	"auth",
	"lfm3",
	"accounting-reconcile",
]);

/** True when `cliArgs` asks solely for the CLI version (`--version` or `-v`). */
export function isVersionOnlyArgs(cliArgs: readonly string[]): boolean {
	return cliArgs.length === 1 && (cliArgs[0] === "--version" || cliArgs[0] === "-v");
}

/** True when `cliArgs` runs a fast-path command that does not need host extensions or Bedrock registration. */
export function isFastPathCliArgs(cliArgs: readonly string[]): boolean {
	const [firstArg] = cliArgs;
	return (
		firstArg === CI_STATUS_COMMAND ||
		firstArg === DECISIONS_COMMAND ||
		firstArg === "--cowork-verdict" ||
		(firstArg === "--provision-herdr" && cliArgs.length === 1) ||
		((cliArgs.includes("--help") || cliArgs.includes("-h")) &&
			firstArg !== BOT_DAEMON_COMMAND &&
			!CLI_COMMAND_ARGUMENTS.has(firstArg ?? ""))
	);
}
