import chalk from "chalk";
import { DefaultPackageManager } from "./core/package-manager.ts";
import { SettingsManager } from "./core/settings/settings-manager.ts";
import {
	APP_NAME,
	detectInstallMethod,
	getAgentDir,
	getSelfUpdateUnavailableInstruction,
	getStandaloneInstallerCommand,
	getStandaloneInstallInstruction,
	type InstallMethod,
	isRunningManagedStandaloneRelease,
} from "./core/storage/runtime-config.ts";
import { ProjectTrustStore, resolveProjectTrust } from "./core/trust-manager.ts";
import { selectConfig } from "./modes/interactive/standalone/config-selector.ts";
import { spawnProcess, waitForChildProcess, waitForChildProcessWithTermination } from "./utils/child-process.ts";

export type PackageCommand = "install" | "remove" | "update" | "list";

type UpdateTarget = { type: "all" } | { type: "self" } | { type: "extensions"; source?: string };

interface PackageCommandOptions {
	command: PackageCommand;
	source?: string;
	updateTarget?: UpdateTarget;
	version?: string;
	force: boolean;
	local: boolean;
	projectTrustOverride?: boolean;
	help: boolean;
	invalidOption?: string;
	invalidArgument?: string;
	missingOptionValue?: string;
	conflictingOptions?: string;
}

export type PackageCommandInstallerRunner = (command: string, args: string[]) => Promise<number | null>;

export interface PackageCommandDependencies {
	runInstaller?: PackageCommandInstallerRunner;
	platform?: NodeJS.Platform;
	installMethod?: InstallMethod;
}

const runInstaller: PackageCommandInstallerRunner = async (command, args) => {
	const child = spawnProcess(command, args, { stdio: "inherit" });
	return waitForChildProcess(child);
};

function reportSettingsErrors(settingsManager: SettingsManager, context: string): void {
	const errors = settingsManager.drainErrors();
	for (const { scope, error } of errors) {
		console.error(chalk.yellow(`Warning (${context}, ${scope} settings): ${error.message}`));
		if (error.stack) {
			console.error(chalk.dim(error.stack));
		}
	}
}

function getPackageCommandUsage(command: PackageCommand): string {
	switch (command) {
		case "install":
		case "remove":
			return `${APP_NAME} ${command} <source> [-l] [--approve|--no-approve]`;
		case "update":
			return `${APP_NAME} update [source|self|pi] [--self] [--extensions] [--extension <source>] [--version <semver>] [--approve|--no-approve] [--force]`;
		case "list":
			return `${APP_NAME} list [--approve|--no-approve]`;
	}
}

function printPackageCommandHelp(command: PackageCommand): void {
	const usage = `${chalk.bold("Usage:")}\n  ${getPackageCommandUsage(command)}`;
	switch (command) {
		case "install":
			console.log(`${usage}

Install a package and add it to settings.

Options:
  -l, --local       Install project-locally (.pi/settings.json)
  -a, --approve     Trust project-local files for this command
  -na, --no-approve Ignore project-local files for this command

Examples:
  ${APP_NAME} install npm:@foo/bar
  ${APP_NAME} install git:github.com/user/repo
  ${APP_NAME} install git:git@github.com:user/repo
  ${APP_NAME} install https://github.com/user/repo
  ${APP_NAME} install ssh://git@github.com/user/repo
  ${APP_NAME} install ./local/path
`);
			return;

		case "remove":
			console.log(`${usage}

Remove a package and its source from settings.
Alias: ${APP_NAME} uninstall <source> [-l]

Options:
  -l, --local       Remove from project settings (.pi/settings.json)
  -a, --approve     Trust project-local files for this command
  -na, --no-approve Ignore project-local files for this command

Examples:
  ${APP_NAME} remove npm:@foo/bar
  ${APP_NAME} uninstall npm:@foo/bar
`);
			return;

		case "update":
			console.log(`${usage}

Update installed packages and run the standalone installer to update pi.

Options:
  --self                  Download and run the standalone pi installer
  --extensions            Update installed packages only
  --extension <source>    Update one package only
  --version <semver>      Install a specific standalone release version (PI_VERSION)
  -a, --approve           Trust project-local files for this command
  -na, --no-approve       Ignore project-local files for this command
  --force                 Force replacing an existing managed release (PI_INSTALL_FORCE=1)

Short forms:
  ${APP_NAME} update                Update extensions, then run the standalone pi installer
  ${APP_NAME} update <source>       Update one package
  ${APP_NAME} update pi             Run the standalone pi installer (self is an alias)
`);
			return;

		case "list":
			console.log(`${usage}

List installed packages from user and project settings.

Options:
  -a, --approve      Trust project-local files for this command
  -na, --no-approve  Ignore project-local files for this command
`);
			return;
	}
}

function parsePackageCommand(args: string[]): PackageCommandOptions | undefined {
	const [rawCommand, ...rest] = args;
	let command: PackageCommand | undefined;
	if (rawCommand === "uninstall") {
		command = "remove";
	} else if (rawCommand === "install" || rawCommand === "remove" || rawCommand === "update" || rawCommand === "list") {
		command = rawCommand;
	}
	if (!command) {
		return undefined;
	}

	let local = false;
	let projectTrustOverride: boolean | undefined;
	let help = false;
	let invalidOption: string | undefined;
	let invalidArgument: string | undefined;
	let missingOptionValue: string | undefined;
	let conflictingOptions: string | undefined;
	let source: string | undefined;
	let selfFlag = false;
	let extensionsFlag = false;
	let force = false;
	let version: string | undefined;
	let extensionFlagSource: string | undefined;

	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index];
		if (arg === "-h" || arg === "--help") {
			help = true;
			continue;
		}

		if (arg === "-l" || arg === "--local") {
			if (command === "install" || command === "remove") {
				local = true;
			} else {
				invalidOption = invalidOption ?? arg;
			}
			continue;
		}

		if (arg === "--self" || arg === "--extensions" || arg === "--force") {
			if (command !== "update") invalidOption ??= arg;
			else if (arg === "--self") selfFlag = true;
			else if (arg === "--extensions") extensionsFlag = true;
			else force = true;
			continue;
		}

		if (arg === "--version" || arg === "--extension") {
			if (command !== "update") {
				invalidOption ??= arg;
				continue;
			}
			const value = rest[index + 1];
			if (!value || value.startsWith("-")) {
				missingOptionValue ??= arg;
			} else if (arg === "--version" ? version : extensionFlagSource) {
				conflictingOptions ??= `${arg} can only be provided once`;
				index++;
			} else {
				if (arg === "--version") version = value;
				else extensionFlagSource = value;
				index++;
			}
			continue;
		}

		const trust = projectTrustFlag(arg);
		if (trust !== undefined) {
			projectTrustOverride = trust;
			continue;
		}

		if (arg.startsWith("-")) {
			invalidOption = invalidOption ?? arg;
			continue;
		}

		if (!source) {
			source = arg;
		} else {
			invalidArgument = invalidArgument ?? arg;
		}
	}

	let updateTarget: UpdateTarget | undefined;
	if (command === "update") {
		if (version && (extensionsFlag || extensionFlagSource || (source && source !== "self" && source !== "pi"))) {
			conflictingOptions = conflictingOptions ?? "--version only applies to standalone self-updates";
		}
		if (extensionFlagSource) {
			if (selfFlag || extensionsFlag) {
				conflictingOptions = conflictingOptions ?? "--extension cannot be combined with --self or --extensions";
			}
			if (source) {
				conflictingOptions = conflictingOptions ?? "--extension cannot be combined with a positional source";
			}
			updateTarget = { type: "extensions", source: extensionFlagSource };
		} else if (source) {
			const sourceIsSelf = source === "self" || source === "pi";
			if (sourceIsSelf) {
				updateTarget = extensionsFlag ? { type: "all" } : { type: "self" };
			} else {
				if (extensionsFlag || selfFlag) {
					conflictingOptions =
						conflictingOptions ?? "positional update targets cannot be combined with --self or --extensions";
				}
				updateTarget = { type: "extensions", source };
			}
		} else if (selfFlag && extensionsFlag) {
			updateTarget = { type: "all" };
		} else if (selfFlag) {
			updateTarget = { type: "self" };
		} else if (extensionsFlag) {
			updateTarget = { type: "extensions" };
		} else {
			updateTarget = { type: "all" };
		}
	}

	return {
		command,
		source,
		updateTarget,
		version,
		force,
		local,
		projectTrustOverride,
		help,
		invalidOption,
		invalidArgument,
		missingOptionValue,
		conflictingOptions,
	};
}

function updateTargetIncludesSelf(target: UpdateTarget): boolean {
	return target.type === "all" || target.type === "self";
}

function updateTargetIncludesExtensions(target: UpdateTarget): boolean {
	return target.type === "all" || target.type === "extensions";
}

/**
 * The standalone installer owns only standalone installs (and migrates legacy package installs).
 * An installation it did not create (source checkout, dev link, wrapper) is updated by whatever provides it.
 */
function isInstallerManaged(dependencies: PackageCommandDependencies): boolean {
	return (dependencies.installMethod ?? detectInstallMethod()) !== "unknown";
}

async function runStandaloneInstaller(
	dependencies: PackageCommandDependencies,
	options: { version?: string; force?: boolean } = {},
): Promise<void> {
	const platform = dependencies.platform ?? process.platform;
	const installer = getStandaloneInstallerCommand(platform, options);
	if (!installer) {
		throw new Error(getStandaloneInstallInstruction(platform));
	}
	const exitCode = await (dependencies.runInstaller ?? runInstaller)(installer.command, installer.args);
	if (exitCode !== 0) {
		throw new Error(`Standalone installer exited with code ${exitCode ?? "unknown"}.`);
	}
}

export async function updateRunningStandaloneRelease(): Promise<{ status: "unavailable" } | { status: "updated" }> {
	if (!isRunningManagedStandaloneRelease()) {
		return { status: "unavailable" };
	}
	const installer = getStandaloneInstallerCommand();
	if (!installer) {
		return { status: "unavailable" };
	}
	const child = spawnProcess(installer.command, installer.args, { stdio: "pipe" });
	child.stdout?.resume();
	child.stderr?.resume();
	const terminal = await waitForChildProcessWithTermination(child, { timeoutMs: 600_000, killGraceMs: 5_000 });
	if (terminal.reason !== "exited" || terminal.code !== 0) {
		throw new Error(
			terminal.reason === "timeout"
				? "Standalone installer timed out."
				: `Standalone installer exited with code ${terminal.code ?? "unknown"}.`,
		);
	}
	return { status: "updated" };
}

function projectTrustFlag(arg: string): boolean | undefined {
	if (arg === "--approve" || arg === "-a") return true;
	if (arg === "--no-approve" || arg === "-na") return false;
	return undefined;
}

function resolveProjectTrusted(cwd: string, agentDir: string, trustOverride: boolean | undefined): boolean {
	if (trustOverride !== undefined) {
		return trustOverride;
	}
	const trustDefault = SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getProjectTrustDefault();
	return resolveProjectTrust(cwd, new ProjectTrustStore(agentDir), trustDefault);
}

function openPackageManager(
	trustOverride: boolean | undefined,
	command: "config" | "package",
	writesProjectConfig = false,
) {
	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const projectTrusted = resolveProjectTrusted(cwd, agentDir, trustOverride);
	if (!projectTrusted && writesProjectConfig) {
		console.error(chalk.red("Project is not trusted. Use --approve to modify local package config."));
		process.exitCode = 1;
		return undefined;
	}
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
	reportSettingsErrors(settingsManager, `${command} command`);
	const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
	return { cwd, agentDir, settingsManager, packageManager };
}

export async function handleConfigCommand(args: string[]): Promise<boolean> {
	if (args[0] !== "config") return false;

	const trustOverride = args.reduce<boolean | undefined>(
		(current, arg) => projectTrustFlag(arg) ?? current,
		undefined,
	);
	const { packageManager, ...config } = openPackageManager(trustOverride, "config")!;
	await selectConfig({ ...config, resolvedPaths: await packageManager.resolve() });

	process.exit(0);
}

export async function handlePackageCommand(
	args: string[],
	dependencies: PackageCommandDependencies = {},
): Promise<boolean> {
	const options = parsePackageCommand(args);
	if (!options) {
		return false;
	}

	if (options.help) {
		printPackageCommandHelp(options.command);
		return true;
	}

	const source = options.source;
	const sourceRequired = options.command === "install" || options.command === "remove";
	const usageError = options.invalidOption
		? `Unknown option ${options.invalidOption} for "${options.command}".`
		: options.missingOptionValue
			? `Missing value for ${options.missingOptionValue}.`
			: options.invalidArgument
				? `Unexpected argument ${options.invalidArgument}.`
				: options.conflictingOptions ||
					(sourceRequired && !source ? `Missing ${options.command} source.` : undefined);
	if (usageError) {
		console.error(chalk.red(usageError));
		const usage = getPackageCommandUsage(options.command);
		console.error(chalk.dim(options.invalidOption ? `Use "${APP_NAME} --help" or "${usage}".` : `Usage: ${usage}`));
		process.exitCode = 1;
		return true;
	}

	const context = openPackageManager(options.projectTrustOverride, "package", sourceRequired && options.local);
	if (!context) return true;
	const { packageManager } = context;

	packageManager.setProgressCallback((event) => {
		if (event.type === "start") {
			process.stdout.write(chalk.dim(`${event.message}\n`));
		}
	});

	try {
		switch (options.command) {
			case "install":
				await packageManager.installAndPersist(source!, { local: options.local });
				console.log(chalk.green(`Installed ${source}`));
				return true;

			case "remove": {
				const removed = await packageManager.removeAndPersist(source!, { local: options.local });
				if (!removed) {
					console.error(chalk.red(`No matching package found for ${source}`));
					process.exitCode = 1;
					return true;
				}
				console.log(chalk.green(`Removed ${source}`));
				return true;
			}

			case "list": {
				const configuredPackages = packageManager.listConfiguredPackages();
				if (configuredPackages.length === 0) {
					console.log(chalk.dim("No packages installed."));
					return true;
				}

				let printed = false;
				for (const [scope, label] of [
					["user", "User"],
					["project", "Project"],
				] as const) {
					const packages = configuredPackages.filter((pkg) => pkg.scope === scope);
					if (!packages.length) continue;
					if (printed) console.log();
					console.log(chalk.bold(`${label} packages:`));
					for (const pkg of packages) {
						const display = pkg.filtered ? `${pkg.source} (filtered)` : pkg.source;
						console.log(`  ${display}`);
						if (pkg.installedPath) console.log(chalk.dim(`    ${pkg.installedPath}`));
					}
					printed = true;
				}

				return true;
			}

			case "update": {
				const target = options.updateTarget ?? { type: "all" };
				if (updateTargetIncludesExtensions(target)) {
					const updateSource = target.type === "extensions" ? target.source : undefined;
					await packageManager.update(updateSource);
					if (updateSource) {
						console.log(chalk.green(`Updated ${updateSource}`));
					} else {
						console.log(chalk.green("Updated packages"));
					}
				}
				if (updateTargetIncludesSelf(target)) {
					if (!isInstallerManaged(dependencies)) {
						const instruction = getSelfUpdateUnavailableInstruction(APP_NAME);
						if (target.type === "self") {
							throw new Error(instruction);
						}
						console.log(chalk.yellow(`Skipped ${APP_NAME} self-update: ${instruction}`));
						return true;
					}
					await runStandaloneInstaller(dependencies, { version: options.version, force: options.force });
					console.log(chalk.green(`Updated ${APP_NAME}`));
					return true;
				}
				return true;
			}
		}
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : "Unknown package command error";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = 1;
		return true;
	}
}
