/**
 * Always-on routines away: the owner's user service that starts the detached bot daemon at login, so event routines
 * and the timed routines of closed sessions keep running after a reboot or logout with no session opened.
 *
 * The service runs `pi --bot-daemon <agentDir>` (see `bot-daemon.ts`): that form claims the daemon lease itself, and
 * exits at once while another daemon of the same or a newer build holds it. Each manager restarts it only after a
 * failure, so an owner's `/bot daemon stop` is respected until the next login. A session that finds a daemon of an
 * older build running restarts a current install through its manager ({@link AwayService.replaceDaemon}), so the
 * replacing daemon stays supervised; without one it launches the daemon detached.
 * - Linux: a `systemd --user` unit. Lingering is reported, never enabled: without it the service starts at login and
 *   stops at logout.
 * - macOS: a launchd user agent.
 * - Windows: a Task Scheduler task at the owner's logon, in the owner's context and without elevation. Its process
 *   launches the daemon detached and hidden, as a session does, and exits.
 *
 * A definition is plain text any process of the user can read, so it names no secret: only PATH (without the installing
 * session's project entries), gh's configuration location and host, and the self-launch variables of a source launch.
 * A daemon the service started has no gh token (a session hands those over on stdin): gh runs with its own stored
 * sign-in, and without one the event routines that need it wait for their session with the existing reason. Provider
 * keys set only in a shell environment are absent too; `status` names them.
 *
 * Installing changes the machine, so it happens only under `routines.away.autostart: "on"` or the explicit command.
 * The hands-off check reads the filesystem only: the install record (`state/away-service/record.json` in the agent directory) holds
 * the digest of the definition's identity (its command, path and principal), and a current record with its definition
 * file present means nothing is run. Only an install, an uninstall, the explicit `status` and the restart that replaces
 * a daemon of an older build run the service manager.
 */

import { existsSync, type FSWatcher, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { type HarnessNoticeObservation, wordedNotice } from "../../kernel/harness-notice-contracts.ts";
import { runSettlesWithin } from "../../kernel/timer-port.ts";
import { sha256Hex, sha256Json } from "../../kernel/utils/sha256.ts";
import { watchPath } from "../../utils/fs-watch.ts";
import { BOT_DAEMON_COMMAND } from "../bots/bot-daemon-command.ts";
import {
	daemonLeasePath,
	isOlderDaemonBuild,
	OWN_DAEMON_BUILD,
	type PersistentBotDaemonStatus,
} from "../delegation/bot-team-routine-helpers.ts";
import type { PersistentBotTeamStore } from "../delegation/persistent-bot-team-store.ts";
import { interfaceText } from "../language/interface-text.ts";
import { daemonServiceEnvironment, environmentOnlyCredentialNames } from "../orchestration/daemon-environment.ts";
import { getStableSelfLaunchTarget } from "../process-matrix/self-launch-target.ts";
import type { RoutineAwayAutostart } from "../settings/settings-schema.ts";
import { configFile, stateFile } from "../storage/agent-paths.ts";
import { APP_NAME } from "../storage/runtime-config.ts";
import { writeFileAtomicSync } from "../util/atomic-file.ts";
import { type ExecResult, execCommand } from "../util/exec.ts";
import type { TimerPort } from "../util/timer-port.ts";
import { isPlainRecord } from "../util/value-guards.ts";

export type AwayServicePlatform = "linux" | "darwin" | "win32";

/** One service definition: everything its render reads, so the render is a pure function of it. */
export interface AwayServiceSpec {
	readonly platform: AwayServicePlatform;
	readonly agentDir: string;
	/** The systemd unit's base name, the launchd label or the scheduled task's name. */
	readonly name: string;
	readonly definitionPath: string;
	/** The daemon's argv, executable first. */
	readonly command: readonly string[];
	readonly workingDirectory: string;
	/** Non-secret variables only (see `daemonServiceEnvironment`); a Windows task carries none. */
	readonly environment: Readonly<Record<string, string>>;
	/** The Windows task's principal and logon trigger user (`DOMAIN\user`). */
	readonly user?: string;
	/** The launchd domain's uid. */
	readonly uid?: number;
}

/** What the module reads from the machine; the process's own values outside a scripted host. */
export interface AwayServiceHost {
	readonly platform: NodeJS.Platform;
	readonly env: NodeJS.ProcessEnv;
	readonly home: string;
	readonly user: string;
	readonly uid?: number;
}

export function processAwayServiceHost(): AwayServiceHost {
	let user: string;
	try {
		user = userInfo().username;
	} catch {
		// No passwd entry for this uid (a container): the login name variables are the only record of the user.
		user = process.env.USER ?? process.env.USERNAME ?? process.env.LOGNAME ?? "";
	}
	const uid = process.getuid?.();
	return {
		platform: process.platform,
		env: process.env,
		home: homedir(),
		user,
		...(uid !== undefined ? { uid } : {}),
	};
}

export type AwayServiceResolution =
	| { readonly ok: true; readonly spec: AwayServiceSpec }
	| { readonly ok: false; readonly reason: string };

/** The unit, label and task name of `agentDir`: one service per agent directory, as one daemon serves it. */
export function awayServiceName(agentDir: string, separator: "-" | "."): string {
	const app = APP_NAME.replace(/[^A-Za-z0-9_-]/g, "-") || "pi";
	const hash = sha256Hex(agentDir).slice(0, 12);
	return [app, "routines", hash].join(separator);
}

const LINE_BREAK = /[\0\r\n]/;

/**
 * The service definition this machine would install for `agentDir`, or why none can be. `projectDir` is the installing
 * session's directory: its own PATH entries never reach the daemon.
 */
export function resolveAwayServiceSpec(
	agentDir: string,
	projectDir: string,
	host: AwayServiceHost = processAwayServiceHost(),
): AwayServiceResolution {
	const { platform } = host;
	if (platform !== "linux" && platform !== "darwin" && platform !== "win32")
		return { ok: false, reason: `no user service manager is supported on ${platform}.` };
	if (!isAbsolute(agentDir)) return { ok: false, reason: "the agent directory is not an absolute path." };
	const target = getStableSelfLaunchTarget();
	if (!target) return { ok: false, reason: "this host has no stable pi launch target." };
	const command = [target.executable, ...target.argsPrefix, BOT_DAEMON_COMMAND, agentDir];
	const launchVariables = Object.entries(target.environment ?? {}).filter(([, value]) => value.length > 0);
	if (platform === "win32") {
		if (launchVariables.length > 0)
			return {
				ok: false,
				reason: `a scheduled task cannot carry this source launch's ${launchVariables.map(([name]) => name).join(" and ")}; install from a released build.`,
			};
		if (command.some((argument) => argument.includes("%") || LINE_BREAK.test(argument)))
			return {
				ok: false,
				reason:
					"Task Scheduler expands %NAME% in a task's command, and this launch command holds a % or a line break.",
			};
		const name = awayServiceName(agentDir, "-");
		const user =
			host.env.USERDOMAIN && host.env.USERNAME ? `${host.env.USERDOMAIN}\\${host.env.USERNAME}` : host.user;
		return {
			ok: true,
			spec: {
				platform,
				agentDir,
				name,
				definitionPath: join(agentDir, `${name}.xml`),
				command,
				workingDirectory: agentDir,
				environment: {},
				user,
			},
		};
	}
	const environment: Record<string, string> = { ...daemonServiceEnvironment(host.env, projectDir) };
	for (const [name, value] of launchVariables) environment[name] = value;
	if ([...command, ...Object.values(environment)].some((value) => LINE_BREAK.test(value)))
		return {
			ok: false,
			reason: "the launch command or its environment holds a line break, which no unit can carry.",
		};
	if (platform === "darwin") {
		if (host.uid === undefined) return { ok: false, reason: "this process has no uid for the launchd user domain." };
		const name = awayServiceName(agentDir, ".");
		return {
			ok: true,
			spec: {
				platform,
				agentDir,
				name,
				definitionPath: join(host.home, "Library", "LaunchAgents", `${name}.plist`),
				command,
				workingDirectory: agentDir,
				environment,
				uid: host.uid,
			},
		};
	}
	const configHome =
		host.env.XDG_CONFIG_HOME && isAbsolute(host.env.XDG_CONFIG_HOME)
			? host.env.XDG_CONFIG_HOME
			: join(host.home, ".config");
	const name = awayServiceName(agentDir, "-");
	return {
		ok: true,
		spec: {
			platform,
			agentDir,
			name,
			definitionPath: join(configHome, "systemd", "user", `${name}.service`),
			command,
			workingDirectory: agentDir,
			environment,
		},
	};
}

/** A systemd specifier is `%x` and a variable reference `$NAME` in ExecStart: both are written doubled. */
function systemdValue(value: string): string {
	return value.replace(/%/g, "%%");
}

function systemdQuoted(value: string, expandsVariables: boolean): string {
	const escaped = systemdValue(value.replace(/\\/g, "\\\\").replace(/"/g, '\\"'));
	return `"${expandsVariables ? escaped.replace(/\$/g, "$$$$") : escaped}"`;
}

function xmlText(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

/** One argument as `CommandLineToArgvW` reads it back. */
function windowsArgument(argument: string): string {
	if (argument.length > 0 && !/[\s"]/.test(argument)) return argument;
	let quoted = '"';
	let backslashes = 0;
	for (const character of argument) {
		if (character === "\\") {
			backslashes++;
			continue;
		}
		quoted += character === '"' ? `${"\\".repeat(backslashes * 2 + 1)}"` : `${"\\".repeat(backslashes)}${character}`;
		backslashes = 0;
	}
	return `${quoted}${"\\".repeat(backslashes * 2)}"`;
}

function description(spec: AwayServiceSpec): string {
	return `${APP_NAME} routines away for ${spec.agentDir}`;
}

/** The definition file's text: deterministic, every path absolute and quoted for its manager. */
export function renderAwayServiceDefinition(spec: AwayServiceSpec): string {
	if (spec.platform === "linux") {
		return [
			"[Unit]",
			`Description=${systemdValue(description(spec))}`,
			"",
			"[Service]",
			"Type=simple",
			`ExecStart=${spec.command.map((argument) => systemdQuoted(argument, true)).join(" ")}`,
			`WorkingDirectory=${systemdValue(spec.workingDirectory)}`,
			...Object.entries(spec.environment)
				.sort(([left], [right]) => left.localeCompare(right))
				.map(([name, value]) => `Environment=${systemdQuoted(`${name}=${value}`, false)}`),
			"Restart=on-failure",
			"RestartSec=30",
			"",
			"[Install]",
			"WantedBy=default.target",
			"",
		].join("\n");
	}
	if (spec.platform === "darwin") {
		const string = (value: string) => `\t\t<string>${xmlText(value)}</string>`;
		return [
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
			'<plist version="1.0">',
			"<dict>",
			"\t<key>Label</key>",
			`\t<string>${xmlText(spec.name)}</string>`,
			"\t<key>ProgramArguments</key>",
			"\t<array>",
			...spec.command.map(string),
			"\t</array>",
			"\t<key>WorkingDirectory</key>",
			`\t<string>${xmlText(spec.workingDirectory)}</string>`,
			"\t<key>EnvironmentVariables</key>",
			"\t<dict>",
			...Object.entries(spec.environment)
				.sort(([left], [right]) => left.localeCompare(right))
				.flatMap(([name, value]) => [`\t\t<key>${xmlText(name)}</key>`, string(value)]),
			"\t</dict>",
			"\t<key>RunAtLoad</key>",
			"\t<true/>",
			"\t<key>KeepAlive</key>",
			"\t<dict>",
			"\t\t<key>SuccessfulExit</key>",
			"\t\t<false/>",
			"\t</dict>",
			"\t<key>ThrottleInterval</key>",
			"\t<integer>30</integer>",
			"\t<key>ProcessType</key>",
			"\t<string>Background</string>",
			"</dict>",
			"</plist>",
			"",
		].join("\n");
	}
	const [executable = "", ...args] = spec.command;
	const user = xmlText(spec.user ?? "");
	return [
		'<?xml version="1.0" encoding="UTF-16"?>',
		'<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
		"  <RegistrationInfo>",
		`    <Description>${xmlText(description(spec))}</Description>`,
		"  </RegistrationInfo>",
		"  <Triggers>",
		"    <LogonTrigger>",
		"      <Enabled>true</Enabled>",
		`      <UserId>${user}</UserId>`,
		"    </LogonTrigger>",
		"  </Triggers>",
		"  <Principals>",
		'    <Principal id="Author">',
		`      <UserId>${user}</UserId>`,
		"      <LogonType>InteractiveToken</LogonType>",
		"      <RunLevel>LeastPrivilege</RunLevel>",
		"    </Principal>",
		"  </Principals>",
		"  <Settings>",
		"    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
		"    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
		"    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
		"    <StartWhenAvailable>true</StartWhenAvailable>",
		"    <AllowStartOnDemand>true</AllowStartOnDemand>",
		"    <Enabled>true</Enabled>",
		"    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
		"    <RestartOnFailure>",
		"      <Interval>PT1M</Interval>",
		"      <Count>3</Count>",
		"    </RestartOnFailure>",
		"  </Settings>",
		'  <Actions Context="Author">',
		"    <Exec>",
		`      <Command>${xmlText(executable)}</Command>`,
		`      <Arguments>${xmlText(args.map(windowsArgument).join(" "))}</Arguments>`,
		`      <WorkingDirectory>${xmlText(spec.workingDirectory)}</WorkingDirectory>`,
		"    </Exec>",
		"  </Actions>",
		"</Task>",
		"",
	].join("\r\n");
}

/** The identity a current install must match: what the manager runs and where; the environment is refreshed by an install. */
export function awayServiceDigest(spec: AwayServiceSpec): string {
	return sha256Json([
		spec.platform,
		spec.name,
		spec.definitionPath,
		spec.command,
		spec.workingDirectory,
		spec.user ?? "",
		spec.uid ?? "",
	]);
}

/** The agent directory's install record and the notice marker. */
export interface AwayServiceRecord {
	readonly version: 1;
	/** When the `notify` notice was kept for the owner; it is given once per agent directory. */
	readonly noticeToldAt?: number;
	readonly install?: {
		readonly platform: AwayServicePlatform;
		readonly name: string;
		readonly definitionPath: string;
		readonly digest: string;
		readonly installedAt: number;
	};
}

/** The install record: machine-written state, so it lives under `state/` (the agent root holds only user-authored files). */
export function awayServiceRecordPath(agentDir: string): string {
	return stateFile(agentDir, "away-service", "record.json");
}

/**
 * The record, or undefined when there is none. One that cannot be read is no record: the service then counts as not
 * installed (an install under `on` rewrites it idempotently) and the notice may be given again.
 */
export function readAwayServiceRecord(agentDir: string): AwayServiceRecord | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(awayServiceRecordPath(agentDir), "utf8"));
	} catch {
		return undefined;
	}
	if (!isPlainRecord(parsed) || parsed.version !== 1) return undefined;
	const noticeToldAt = typeof parsed.noticeToldAt === "number" ? parsed.noticeToldAt : undefined;
	const install = isPlainRecord(parsed.install) ? parsed.install : undefined;
	const valid =
		install &&
		(install.platform === "linux" || install.platform === "darwin" || install.platform === "win32") &&
		typeof install.name === "string" &&
		typeof install.definitionPath === "string" &&
		typeof install.digest === "string" &&
		typeof install.installedAt === "number";
	return {
		version: 1,
		...(noticeToldAt !== undefined ? { noticeToldAt } : {}),
		...(valid
			? {
					install: {
						platform: install.platform as AwayServicePlatform,
						name: install.name as string,
						definitionPath: install.definitionPath as string,
						digest: install.digest as string,
						installedAt: install.installedAt as number,
					},
				}
			: {}),
	};
}

function writeAwayServiceRecord(agentDir: string, record: AwayServiceRecord): void {
	writeFileAtomicSync(awayServiceRecordPath(agentDir), `${JSON.stringify(record, null, 2)}\n`);
}

export function isAwayServiceCurrent(record: AwayServiceRecord | undefined, spec: AwayServiceSpec): boolean {
	return record?.install?.digest === awayServiceDigest(spec) && existsSync(spec.definitionPath);
}

const SYSTEMD_RUNTIME = "/run/systemd/system";
const LAUNCHCTL = "/bin/launchctl";

function schtasksPath(host: AwayServiceHost): string {
	return join(host.env.SystemRoot ?? host.env.SYSTEMROOT ?? "C:\\Windows", "System32", "schtasks.exe");
}

function isWsl(host: AwayServiceHost): boolean {
	return Boolean(host.env.WSL_DISTRO_NAME) || existsSync("/proc/sys/fs/binfmt_misc/WSLInterop");
}

/** Why this machine's service manager cannot take the definition, read from the filesystem only; undefined when it can. */
export function awayServiceManagerAbsence(spec: AwayServiceSpec, host: AwayServiceHost): string | undefined {
	if (spec.platform === "linux") {
		if (existsSync(SYSTEMD_RUNTIME)) return undefined;
		return isWsl(host)
			? "systemd does not run in this WSL distribution: set `systemd=true` under `[boot]` in /etc/wsl.conf and restart the distribution (`wsl --shutdown`). A WSL distribution starts only when it is opened after Windows starts."
			: `systemd is not this machine's service manager (${SYSTEMD_RUNTIME} is absent), so no user service can be installed.`;
	}
	if (spec.platform === "darwin") return existsSync(LAUNCHCTL) ? undefined : `launchctl is missing at ${LAUNCHCTL}.`;
	const schtasks = schtasksPath(host);
	return existsSync(schtasks) ? undefined : `Task Scheduler's schtasks.exe is missing at ${schtasks}.`;
}

function lingerPath(host: AwayServiceHost): string {
	return `/var/lib/systemd/linger/${host.user}`;
}

interface ManagerCommand {
	readonly file: string;
	readonly args: readonly string[];
	/** A failure is reported, and the steps after it still run. */
	readonly tolerated?: boolean;
}

function systemctl(...args: string[]): ManagerCommand {
	return { file: "systemctl", args: ["--user", ...args] };
}

function unitName(spec: AwayServiceSpec): string {
	return `${spec.name}.service`;
}

function launchdDomain(spec: AwayServiceSpec): string {
	return `gui/${spec.uid ?? ""}`;
}

function installCommands(spec: AwayServiceSpec, host: AwayServiceHost, existed: boolean): ManagerCommand[] {
	if (spec.platform === "linux")
		return [systemctl("daemon-reload"), systemctl("enable", unitName(spec)), systemctl("restart", unitName(spec))];
	if (spec.platform === "darwin")
		return [
			...(existed ? uninstallCommands(spec, host) : []),
			{ file: LAUNCHCTL, args: ["enable", `${launchdDomain(spec)}/${spec.name}`] },
			{ file: LAUNCHCTL, args: ["bootstrap", launchdDomain(spec), spec.definitionPath] },
		];
	const schtasks = schtasksPath(host);
	return [
		{ file: schtasks, args: ["/Create", "/TN", spec.name, "/XML", spec.definitionPath, "/F"] },
		{ file: schtasks, args: ["/Run", "/TN", spec.name] },
	];
}

function uninstallCommands(spec: AwayServiceSpec, host: AwayServiceHost): ManagerCommand[] {
	if (spec.platform === "linux") return [{ ...systemctl("disable", "--now", unitName(spec)), tolerated: true }];
	if (spec.platform === "darwin")
		return [{ file: LAUNCHCTL, args: ["bootout", `${launchdDomain(spec)}/${spec.name}`], tolerated: true }];
	return [{ file: schtasksPath(host), args: ["/Delete", "/TN", spec.name, "/F"], tolerated: true }];
}

const MANAGER_COMMAND_TIMEOUT_MS = 30_000;
/** A closing session gives a handoff install time to finish, then cancels it. */
const HANDOFF_INSTALL_GRACE_MS = 20_000;
/** How long an install waits for a daemon to hold the lease after the manager started it. */
const LEASE_WAIT_MS = 20_000;
const MAX_MANAGER_TEXT = 400;

function commandText(command: ManagerCommand): string {
	return [basename(command.file), ...command.args].join(" ");
}

function resultText(result: ExecResult): string {
	const text = (result.errorMessage ?? (result.stderr.trim() || result.stdout.trim())) || `exit code ${result.code}`;
	return text.length > MAX_MANAGER_TEXT ? `${text.slice(0, MAX_MANAGER_TEXT)}...` : text;
}

async function runManagerCommand(
	command: ManagerCommand,
	cwd: string,
	signal: AbortSignal | undefined,
): Promise<ExecResult> {
	try {
		return await execCommand(command.file, [...command.args], cwd, {
			timeout: MANAGER_COMMAND_TIMEOUT_MS,
			...(signal ? { signal } : {}),
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			stdout: "",
			stderr: "",
			code: 1,
			killed: false,
			stdoutTruncated: false,
			stderrTruncated: false,
			errorMessage: message,
		};
	}
}

export interface AwayServiceOutcome {
	readonly ok: boolean;
	readonly detail: string;
}

export interface AwayServiceManagerDeps {
	readonly store: PersistentBotTeamStore;
	readonly clock: TimerPort;
	readonly host: AwayServiceHost;
	readonly signal?: AbortSignal;
}

/** Waits for a daemon `accepts` to hold the lease: a watch on the lease directory, ended by the deadline. */
function awaitDaemonLease(
	deps: AwayServiceManagerDeps,
	accepts: (status: PersistentBotDaemonStatus) => boolean = (status) => status.running,
): Promise<PersistentBotDaemonStatus> {
	const { store, clock, signal } = deps;
	const read = () => store.getDaemonStatus(clock.now());
	const first = read();
	if (accepts(first)) return Promise.resolve(first);
	return new Promise((resolve) => {
		let watcher: FSWatcher | undefined;
		let settled = false;
		const finish = (): void => {
			if (settled) return;
			settled = true;
			watcher?.close();
			clock.clearTimeout(deadline);
			signal?.removeEventListener("abort", finish);
			resolve(read());
		};
		const deadline = clock.setTimeout(finish, LEASE_WAIT_MS);
		signal?.addEventListener("abort", finish, { once: true });
		const leaseFile = daemonLeasePath(store.getStoreFilePath());
		try {
			watcher = watchPath(dirname(leaseFile), { persistent: false }, (_event, filename) => {
				if (filename !== null && filename.toString() !== basename(leaseFile)) return;
				if (accepts(read())) finish();
			});
			watcher.on("error", () => {
				watcher?.close();
				watcher = undefined;
			});
		} catch {
			// No watch on this filesystem: the deadline still reads the lease once more and settles the wait.
			watcher = undefined;
		}
	});
}

function writeDefinition(spec: AwayServiceSpec): void {
	const text = renderAwayServiceDefinition(spec);
	if (spec.platform === "win32") {
		// Task Scheduler reads a task file as UTF-16; schtasks takes it and keeps its own copy, so no atomic swap is needed.
		mkdirSync(dirname(spec.definitionPath), { recursive: true });
		writeFileSync(spec.definitionPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]));
		return;
	}
	writeFileAtomicSync(spec.definitionPath, text);
}

/** Runs the manager's install commands in order: what failed, or undefined once every required one succeeded. */
async function runInstallCommands(
	spec: AwayServiceSpec,
	deps: AwayServiceManagerDeps,
	existed: boolean,
): Promise<string | undefined> {
	for (const command of installCommands(spec, deps.host, existed)) {
		if (deps.signal?.aborted) return "the install was stopped.";
		const result = await runManagerCommand(command, spec.workingDirectory, deps.signal);
		if (result.code !== 0 && !command.tolerated) return `\`${commandText(command)}\` failed: ${resultText(result)}`;
	}
	return undefined;
}

/**
 * Restarts a current install through its manager with the install's own commands (the definition is not rewritten),
 * so the service's daemon runs this machine's installed build under the manager: it claims the lease, replacing a
 * daemon of an older build. Succeeds once a daemon of `build` or a newer one holds the lease. Never rejects.
 */
async function restartAwayService(
	spec: AwayServiceSpec,
	deps: AwayServiceManagerDeps,
	build: string | undefined,
): Promise<AwayServiceOutcome> {
	try {
		const failed = await runInstallCommands(spec, deps, true);
		if (failed) return { ok: false, detail: interfaceText().botTeam.serviceRestartFailed(failed) };
		const lease = await awaitDaemonLease(
			deps,
			(status) => status.running && !isOlderDaemonBuild(status.build, build),
		);
		if (!lease.running || isOlderDaemonBuild(lease.build, build))
			return {
				ok: false,
				detail: interfaceText().botTeam.serviceRestartNoLease(build, LEASE_WAIT_MS / 1000),
			};
		return {
			ok: true,
			detail: interfaceText().botTeam.serviceRestarted(lease.build),
		};
	} catch (error) {
		return {
			ok: false,
			detail: interfaceText().botTeam.serviceRestartFailed(error instanceof Error ? error.message : String(error)),
		};
	}
}

/**
 * Writes the definition, enables and starts it, records the install and waits for a daemon to hold the lease.
 * Idempotent: an install over a current one rewrites the same definition and restarts it. Never rejects.
 */
export async function installAwayService(
	spec: AwayServiceSpec,
	deps: AwayServiceManagerDeps,
): Promise<AwayServiceOutcome> {
	const absence = awayServiceManagerAbsence(spec, deps.host);
	if (absence) return { ok: false, detail: interfaceText().botTeam.serviceRefused(absence) };
	try {
		const existed = existsSync(spec.definitionPath);
		writeDefinition(spec);
		const failed = await runInstallCommands(spec, deps, existed);
		if (failed) return { ok: false, detail: interfaceText().botTeam.serviceRefused(failed) };
		if (deps.signal?.aborted) return { ok: false, detail: "The always-on install was stopped." };
		const record = readAwayServiceRecord(spec.agentDir);
		writeAwayServiceRecord(spec.agentDir, {
			...record,
			version: 1,
			install: {
				platform: spec.platform,
				name: spec.name,
				definitionPath: spec.definitionPath,
				digest: awayServiceDigest(spec),
				installedAt: deps.clock.now(),
			},
		});
		const lease = await awaitDaemonLease(deps);
		if (!lease.running)
			return {
				ok: false,
				detail: interfaceText().botTeam.serviceNoLease(spec.definitionPath, LEASE_WAIT_MS / 1000),
			};
		return {
			ok: true,
			detail: interfaceText().botTeam.serviceInstalled(spec.definitionPath, lease.pid),
		};
	} catch (error) {
		return {
			ok: false,
			detail: interfaceText().botTeam.serviceRefused(error instanceof Error ? error.message : String(error)),
		};
	}
}

/** Disables and removes the service and its record; the notice marker is kept. Never rejects. */
export async function uninstallAwayService(
	spec: AwayServiceSpec,
	deps: AwayServiceManagerDeps,
): Promise<AwayServiceOutcome> {
	const problems: string[] = [];
	try {
		const record = readAwayServiceRecord(spec.agentDir);
		const installedPath = record?.install?.definitionPath ?? spec.definitionPath;
		if (!awayServiceManagerAbsence(spec, deps.host)) {
			for (const command of uninstallCommands(spec, deps.host)) {
				const result = await runManagerCommand(command, spec.workingDirectory, deps.signal);
				if (result.code !== 0) problems.push(`\`${commandText(command)}\`: ${resultText(result)}`);
			}
		}
		rmSync(installedPath, { force: true });
		if (spec.platform === "linux" && !awayServiceManagerAbsence(spec, deps.host)) {
			const reload = systemctl("daemon-reload");
			const result = await runManagerCommand(reload, spec.workingDirectory, deps.signal);
			if (result.code !== 0) problems.push(`\`${commandText(reload)}\`: ${resultText(result)}`);
		}
		writeAwayServiceRecord(spec.agentDir, {
			version: 1,
			...(record?.noticeToldAt !== undefined ? { noticeToldAt: record.noticeToldAt } : {}),
		});
	} catch (error) {
		return {
			ok: false,
			detail: interfaceText().botTeam.serviceRemoveFailed(error instanceof Error ? error.message : String(error)),
		};
	}
	const words = interfaceText().botTeam;
	const running = spec.platform === "win32" ? words.serviceRemovedRunningTask : words.serviceRemovedRunningService;
	return {
		ok: true,
		detail: words.serviceRemoved(spec.definitionPath, running, problems.join("; ")),
	};
}

/** The read-only view of the service: filesystem reads only, for `/bot daemon status` and the status snapshot. */
export interface AwayServiceInspection {
	readonly autostart: RoutineAwayAutostart;
	/** Why no service can be installed here; absent when one can. */
	readonly unavailable?: string;
	readonly installed: boolean;
	/** The record matches what this machine would install now. */
	readonly current: boolean;
	readonly definitionPath?: string;
	readonly installedAt?: number;
	/** Linux only: whether the owner's user manager lingers (runs without a login). */
	readonly lingering?: boolean;
	readonly lease: {
		readonly running: boolean;
		readonly pid?: number;
		/** Milliseconds since the holder last renewed, while one holds the lease. */
		readonly heartbeatAgeMs?: number;
	};
}

interface ResolvedAwayService extends AwayServiceManagerDeps {
	readonly agentDir: string;
	readonly resolution: AwayServiceResolution;
}

function inspectAwayService(
	{ store, clock, host, agentDir, resolution }: ResolvedAwayService,
	autostart: RoutineAwayAutostart,
): AwayServiceInspection {
	const record = readAwayServiceRecord(agentDir);
	const now = clock.now();
	const status = store.getDaemonStatus(now);
	const unavailable = resolution.ok ? awayServiceManagerAbsence(resolution.spec, host) : resolution.reason;
	const definitionPath =
		record?.install?.definitionPath ?? (resolution.ok ? resolution.spec.definitionPath : undefined);
	return {
		autostart,
		...(unavailable !== undefined ? { unavailable } : {}),
		installed: record?.install !== undefined && existsSync(record.install.definitionPath),
		current: resolution.ok && isAwayServiceCurrent(record, resolution.spec),
		...(definitionPath !== undefined ? { definitionPath } : {}),
		...(record?.install ? { installedAt: record.install.installedAt } : {}),
		...(host.platform === "linux" ? { lingering: existsSync(lingerPath(host)) } : {}),
		lease: {
			running: status.running,
			...(status.pid !== undefined ? { pid: status.pid } : {}),
			...(status.running && status.lastHeartbeatAt !== undefined
				? { heartbeatAgeMs: Math.max(0, now - status.lastHeartbeatAt) }
				: {}),
		},
	};
}

/** One line for `/bot daemon status`. */
export function describeAwayServiceInspection(inspection: AwayServiceInspection): string {
	const words = interfaceText().chat;
	const mode = words.alwaysOnMode(inspection.autostart);
	if (!inspection.installed) return words.alwaysOnMissing(mode, inspection.unavailable);
	return words.alwaysOnInstalled(
		inspection.definitionPath ?? "",
		inspection.current ?? true,
		mode,
		inspection.lingering === false,
	);
}

function keyValues(text: string): Map<string, string> {
	const values = new Map<string, string>();
	for (const line of text.split(/\r?\n/)) {
		const index = line.indexOf("=");
		if (index > 0) values.set(line.slice(0, index).trim(), line.slice(index + 1).trim());
	}
	return values;
}

function ageText(ms: number): string {
	return ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;
}

/** The explicit status: the inspection plus the manager's own state, and why an installed service runs no daemon. */
async function awayServiceStatus(deps: ResolvedAwayService, autostart: RoutineAwayAutostart): Promise<string[]> {
	const inspection = inspectAwayService(deps, autostart);
	const spec = deps.resolution.ok ? deps.resolution.spec : undefined;
	const words = interfaceText().botTeam;
	const lines = [describeAwayServiceInspection(inspection)];
	const { lease } = inspection;
	lines.push(
		lease.running
			? words.serviceLeaseHeld(
					lease.pid,
					lease.heartbeatAgeMs === undefined ? undefined : ageText(lease.heartbeatAgeMs),
				)
			: words.serviceLeaseFree,
	);
	if (spec && inspection.installed && !inspection.unavailable) {
		let managerState: string | undefined;
		let why: string | undefined;
		if (spec.platform === "linux") {
			const command = systemctl(
				"show",
				unitName(spec),
				"--property=LoadState,UnitFileState,ActiveState,SubState,Result,ExecMainStatus",
			);
			const result = await runManagerCommand(command, spec.workingDirectory, deps.signal);
			if (result.code === 0) {
				const values = keyValues(result.stdout);
				managerState = words.serviceSystemd(
					values.get("UnitFileState") ?? "unknown",
					values.get("ActiveState") ?? "unknown",
					values.get("SubState") ?? "unknown",
				);
				if (values.get("ActiveState") === "failed")
					why = words.serviceSystemdFailed(
						values.get("Result") ?? "unknown",
						values.get("ExecMainStatus") ?? "unknown",
						unitName(spec),
					);
				else if (values.get("ActiveState") === "inactive") why = words.serviceSystemdInactive;
			} else managerState = words.serviceSystemdSilent(resultText(result));
		} else if (spec.platform === "darwin") {
			const command = { file: LAUNCHCTL, args: ["print", `${launchdDomain(spec)}/${spec.name}`] };
			const result = await runManagerCommand(command, spec.workingDirectory, deps.signal);
			if (result.code === 0) {
				const state = /\bstate = (\S+)/.exec(result.stdout)?.[1] ?? "unknown";
				const lastExit = /\blast exit code = ([^\n]+)/.exec(result.stdout)?.[1]?.trim();
				managerState = words.serviceLaunchd(state, lastExit);
				if (state !== "running") why = words.serviceLaunchdIdle;
			} else managerState = words.serviceLaunchdUnloaded;
		} else {
			const command = { file: schtasksPath(deps.host), args: ["/Query", "/TN", spec.name] };
			const result = await runManagerCommand(command, spec.workingDirectory, deps.signal);
			managerState = result.code === 0 ? words.serviceTaskRegistered : words.serviceTaskMissing(resultText(result));
			why = words.serviceTaskIdle;
		}
		lines.push(managerState);
		if (!lease.running && why) lines.push(words.serviceWhyNoDaemon(why));
	}
	const shellOnly = environmentOnlyCredentialNames(deps.host.env, [
		configFile(deps.agentDir, "auth.json"),
		configFile(deps.agentDir, "models.json"),
	]);
	if (shellOnly.length > 0) lines.push(words.serviceShellCredentials(shellOnly.join(", ")));
	lines.push(words.serviceGhSignIn);
	return lines;
}

export interface AwayServiceDeps {
	readonly store: () => PersistentBotTeamStore;
	/** The session's directory: its own PATH entries never reach a service definition. */
	readonly projectDir: () => string;
	readonly clock: TimerPort;
	readonly autostart: () => RoutineAwayAutostart;
	/** Keeps one owner notice (`routine-away-service`); true when the owner is told. */
	readonly observeNotice: (read: () => HarnessNoticeObservation | undefined) => boolean;
	readonly warn: (message: string) => void;
	readonly host?: AwayServiceHost;
}

/**
 * The session runtime's owner of the always-on service: the hands-off reconcile at session start and routine save,
 * the restart that replaces a daemon of an older build under the manager, and the explicit install, uninstall, status
 * and inspection. One manager operation runs at a time; `close` stops and joins it.
 */
export class AwayService {
	private readonly deps: AwayServiceDeps;
	private readonly abort = new AbortController();
	private managing: Promise<AwayServiceOutcome> | undefined;
	/** The identity whose hands-off install was refused or failed in this runtime: reported once, never retried. */
	private refused: string | undefined;
	/** The install whose restart for a replacement failed in this runtime: later replacements launch detached. */
	private restartFailed: string | undefined;
	private closing = false;
	private closed = false;

	constructor(deps: AwayServiceDeps) {
		this.deps = deps;
	}

	/** Resolve once per operation so the manager uses the same home and host as the definition. */
	private resolve(): ResolvedAwayService {
		const store = this.deps.store();
		const host = this.deps.host ?? processAwayServiceHost();
		const agentDir = store.getAgentDir();
		return {
			store,
			host,
			agentDir,
			clock: this.deps.clock,
			signal: this.abort.signal,
			resolution: resolveAwayServiceSpec(agentDir, this.deps.projectDir(), host),
		};
	}

	/**
	 * Applies `routines.away.autostart` while the daemon has work (`awayWork`: enabled routines plus channels served
	 * while no session is open): `notify` gives its notice once per agent directory, `on` installs a service that is
	 * missing or not current, `off` does nothing. Filesystem reads only, unless an install is due.
	 */
	reconcile(awayWork: number): void {
		if (this.closed || this.closing || awayWork === 0) return;
		const mode = this.deps.autostart();
		if (mode === "off") return;
		const service = this.resolve();
		const { host, agentDir, resolution } = service;
		const record = readAwayServiceRecord(agentDir);
		if (resolution.ok && isAwayServiceCurrent(record, resolution.spec)) return;
		const unavailable = resolution.ok ? awayServiceManagerAbsence(resolution.spec, host) : resolution.reason;
		if (mode === "notify") {
			if (record?.noticeToldAt !== undefined) return;
			const told = this.deps.observeNotice(() =>
				unavailable === undefined
					? wordedNotice("always-on-available", (words) => words.notices.awayService.available)
					: wordedNotice("always-on-unavailable", (words) => words.notices.awayService.unavailable(unavailable)),
			);
			if (told) writeAwayServiceRecord(agentDir, { ...record, version: 1, noticeToldAt: this.deps.clock.now() });
			return;
		}
		if (this.managing) return;
		const key = resolution.ok ? awayServiceDigest(resolution.spec) : `unresolved:${resolution.reason}`;
		if (this.refused === key) return;
		if (!resolution.ok || unavailable !== undefined) {
			this.refused = key;
			this.deps.warn(interfaceText().botTeam.serviceRefused(unavailable ?? key));
			return;
		}
		void this.track(installAwayService(resolution.spec, service)).then((outcome) => {
			if (outcome.ok || this.closed) return;
			this.refused = key;
			this.deps.warn(outcome.detail);
		});
	}

	/** One manager operation at a time; `close` joins it. */
	private track(operation: Promise<AwayServiceOutcome>): Promise<AwayServiceOutcome> {
		const running = operation.finally(() => {
			if (this.managing === running) this.managing = undefined;
		});
		this.managing = running;
		return running;
	}

	/**
	 * Replaces a running daemon of an older build through the installed service, so this machine's installed build runs
	 * under the manager: only while the install is current and its manager is present, and not again in this runtime
	 * after a restart for the same install failed. False when the service cannot take it (the caller launches the
	 * daemon detached); `fallback` runs, once, with why a restart did not bring a daemon of this build up. An install or
	 * restart in flight already restarts the service. An explicit removal also takes precedence over replacement.
	 */
	replaceDaemon(fallback: (reason: string) => void): boolean {
		if (this.closed || this.closing) return false;
		if (this.managing) return true;
		const service = this.resolve();
		const { host, resolution } = service;
		if (
			!resolution.ok ||
			!isAwayServiceCurrent(readAwayServiceRecord(resolution.spec.agentDir), resolution.spec) ||
			awayServiceManagerAbsence(resolution.spec, host) !== undefined
		)
			return false;
		const key = awayServiceDigest(resolution.spec);
		if (this.restartFailed === key) return false;
		void this.track(restartAwayService(resolution.spec, service, OWN_DAEMON_BUILD)).then((outcome) => {
			if (outcome.ok || this.closed) return;
			this.restartFailed = key;
			fallback(outcome.detail);
		});
		return true;
	}

	/** Explicit commands ignore autostart. Callers waiting on the same operation must take turns. */
	private async manage(action: "install" | "uninstall"): Promise<AwayServiceOutcome> {
		while (!this.closed && !this.closing) {
			await this.managing;
			if (!this.managing) break;
		}
		const words = interfaceText().botTeam;
		if (this.closed || this.closing) return { ok: false, detail: words.serviceClosing };
		const service = this.resolve();
		const { resolution } = service;
		if (!resolution.ok) {
			const refuse = action === "install" ? words.serviceRefused : words.serviceNoServiceHere;
			return { ok: false, detail: refuse(resolution.reason) };
		}
		if (action === "uninstall") return this.track(uninstallAwayService(resolution.spec, service));
		const outcome = await this.track(installAwayService(resolution.spec, service));
		if (outcome.ok) this.refused = undefined;
		return outcome;
	}

	install(): Promise<AwayServiceOutcome> {
		return this.manage("install");
	}

	uninstall(): Promise<AwayServiceOutcome> {
		return this.manage("uninstall");
	}

	inspect(): AwayServiceInspection {
		return inspectAwayService(this.resolve(), this.deps.autostart());
	}

	async status(): Promise<string[]> {
		return awayServiceStatus(this.resolve(), this.deps.autostart());
	}

	/** Prevent queued commands from starting and abort and join the active manager operation. */
	async close(): Promise<void> {
		this.closed = true;
		this.abort.abort();
		await this.managing;
	}

	/** Let a handoff reconciliation finish, within a bound, before cancelling and joining the manager. */
	async closeAfterHandoff(): Promise<void> {
		this.closing = true;
		if (this.managing && !(await runSettlesWithin(this.managing, HANDOFF_INSTALL_GRACE_MS)))
			this.deps.warn("The always-on service operation did not finish before shutdown; it was stopped.");
		await this.close();
	}
}
