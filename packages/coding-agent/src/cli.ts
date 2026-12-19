#!/usr/bin/env node
/**
 * CLI entry point for the refactored coding agent.
 * Uses main.ts with AgentSession and new mode modules.
 *
 * Test with: npx tsx src/cli-new.ts [args...]
 */
import type { Args } from "./cli/args.ts";
import { APP_NAME, VERSION } from "./core/storage/runtime-config.ts";
import { BOT_DAEMON_COMMAND, CI_STATUS_COMMAND, DECISIONS_COMMAND } from "./kernel/cli-command-ids.ts";

process.title = APP_NAME;
process.env.PI_CODING_AGENT = "true";
process.env.AI_AGENT = "pi";
process.emitWarning = (() => {}) as typeof process.emitWarning;

const cliArgs = process.argv.slice(2);
const [firstArg] = cliArgs;
// First arguments that run a command instead of a session: their own parser reads the rest, so
// neither the session parser nor the session help may take them.
const commandArguments = new Set([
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

// Fast path: version needs nothing beyond config.ts (already loaded). Mirrors main.ts's
// `parsed.version` output exactly; skipping main's import graph turns ~1s into ~150ms.
// Must run before HTTP/undici setup so a compiled `pi --version` cannot die on dispatcher init.
if ((firstArg === "--version" || firstArg === "-v") && cliArgs.length === 1) {
	console.log(VERSION);
	process.exit(0);
}

if (firstArg === CI_STATUS_COMMAND) {
	const { runCiStatusCommand } = await import("./host/ci/ci-status-command.ts");
	await runCiStatusCommand(cliArgs.slice(1));
	process.exit(0);
}

// The decision ledger's command reads one database: it runs here, without the session program.
if (firstArg === DECISIONS_COMMAND) {
	const { runDecisionsEntry } = await import("./cli/decisions-command.ts");
	process.exit(await runDecisionsEntry(cliArgs.slice(1)));
}

// The detached bot daemon is pi's own routine process, started by a session through the stable self-launch target.
// It never parses as a session launch and never binds a supervisor channel it may have inherited.
if (firstArg === BOT_DAEMON_COMMAND) {
	await import("./core/sdk.ts");
	const { runBotDaemonEntry } = await import("./host/bot-daemon-entry.ts");
	process.exit(await runBotDaemonEntry(cliArgs.slice(1)));
}

// An interactive launch owns the terminal from here: keys typed while the program loads stay raw
// instead of being echoed and having Enter turned into a newline. A supervised launch is decided here
// too, before the session program loads: the parent only supervises, the child runs the session.
let launchArgs: Args | undefined;
let interactiveLaunch = false;
if (!commandArguments.has(firstArg ?? "") && firstArg !== "--cowork-verdict") {
	const [{ parseArgs, resolveAppMode }, { holdStartupTypeahead }] = await Promise.all([
		import("./cli/args.ts"),
		import("./cli/startup-typeahead.ts"),
	]);
	launchArgs = parseArgs(cliArgs);
	interactiveLaunch =
		resolveAppMode(launchArgs, process.stdin.isTTY) === "interactive" &&
		!launchArgs.help &&
		launchArgs.listModels === undefined &&
		!launchArgs.export;
	if (interactiveLaunch) holdStartupTypeahead();
}

// Fast path for live cowork verdicts from managed lazygit panes/preview bars; avoids loading main.ts.
if (firstArg === "--cowork-verdict") {
	const { runCoworkVerdictCommand } = await import("./core/cowork/bridge.ts");
	process.exit(await runCoworkVerdictCommand(cliArgs.slice(1)));
}

// Installers use the activated release's sole Herdr provisioner, without loading sessions/settings.
if (firstArg === "--provision-herdr" && cliArgs.length === 1) {
	await configureDefaultHttpDispatcher();
	const { runHerdrProvisionCommand } = await import("./core/collaboration/herdr-provision.ts");
	await runHerdrProvisionCommand();
	process.exit(0);
}
if ((cliArgs.includes("--help") || cliArgs.includes("-h")) && !commandArguments.has(firstArg ?? "")) {
	const [{ parseArgs, printHelp }, { takeOverStdout }] = await Promise.all([
		import("./cli/args.ts"),
		import("./core/output-guard.ts"),
	]);
	const parsed = parseArgs(cliArgs);
	if (parsed.mode === "json" || parsed.mode === "rpc" || parsed.print || !process.stdin.isTTY) {
		takeOverStdout();
	}
	printHelp([]);
	process.exit(0);
}

const supervised = launchArgs !== undefined && (await superviseBeforeLoading(launchArgs));
if (!supervised) {
	const { warmHostIdentity } = await import("./kernel/reliability/host-identity.ts");
	// Off Linux the machine id is read by a spawned process: it starts here, beside the program's loading, and is awaited
	// before `main` writes anything (`host-identity.ts`).
	void warmHostIdentity();
	const processEnd = await import("./core/process-end-recorder.ts");
	// The interactive runtime (a supervisor's child, or an unsupervised interactive session) observes every end of its process from
	// here, before its program loads; the supervisor parent never reaches this. Print and RPC hosts are not observed: their modes end
	// through their own process.exit calls, which declare no end.
	if (interactiveLaunch) processEnd.installProcessEndRecorder();
	try {
		await configureDefaultHttpDispatcher();
		// Extensions this process loads bind to its live modules; see host-extension-modules.ts.
		await import("./entry/host-extension-modules.ts");
		// The built-in model providers are registered once, here, by the process root.
		const { registerBuiltInApiProviders } = await import("@caupulican/pi-ai/register-builtins");
		registerBuiltInApiProviders();
		const { main } = await import("./main.ts");
		await warmHostIdentity();
		await main(cliArgs);
	} catch (error: unknown) {
		processEnd.exitForEntryFailure(error);
	}
	// The program finished: the event loop draining from here is this process's declared end.
	processEnd.declareExit("completed");
}

/** Configure network defaults before the request-handling process loads its providers and extensions. */
async function configureDefaultHttpDispatcher(): Promise<void> {
	const { configureHttpDispatcher } = await import("./core/util/http-dispatcher.ts");
	configureHttpDispatcher();
}

/** Runs a supervised interactive launch without loading the session program into this process. */
async function superviseBeforeLoading(parsed: Args): Promise<boolean> {
	const [{ isSupervisedInteractiveLaunch }, { initializeRuntimeChildChannel }] = await Promise.all([
		import("./cli/launch.ts"),
		import("./cli/runtime-channel.ts"),
	]);
	// A supervised child carries its supervisor's envelope; binding it first makes this launch the child.
	if (initializeRuntimeChildChannel()) return false;
	if (!isSupervisedInteractiveLaunch(cliArgs, parsed, process.env, process.stdin.isTTY)) return false;
	const { superviseInteractiveRuntime } = await import("./cli/runtime-supervision.ts");
	return superviseInteractiveRuntime(cliArgs);
}
