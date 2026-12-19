import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getStableSelfLaunchTarget } from "../../core/process-matrix/self-launch-target.ts";
import { CI_STATUS_COMMAND } from "../../kernel/cli-command-ids.ts";
import { CI_WORKFLOW } from "./ci-provider.ts";
import { CiSourceStore, ciSourceRunHistory } from "./ci-source-store.ts";
import {
	type CiGitPaths,
	type CiStatusRecord,
	ciDiagnostic,
	completedCiStatus,
	describeStatus,
	missingCiRun,
	readCiHead,
	readCiStatus,
	resolveCiGitPaths,
	statusFile,
	writeCiStatus,
} from "./ci-status-record.ts";
import { createCiCommandPort, GithubActionsCiProvider } from "./github-actions-ci-provider.ts";

export { commitObligation, statusDirectory } from "./ci-status-record.ts";
export { CI_STATUS_COMMAND, describeStatus, readCiStatus, statusFile };

const REGISTRATION_INTERVAL_MS = 20_000;
const REGISTERED_WATCH = "watch-registered";

export function prePushTargets(stdin: string): { sha: string; branch: string }[] {
	return stdin
		.split("\n")
		.map((line) => line.trim().split(/\s+/u))
		.filter((parts) => parts.length === 4 && !/^0+$/.test(parts[1]) && parts[2].startsWith("refs/heads/"))
		.map(([, sha, remoteRef]) => ({ sha, branch: remoteRef.slice("refs/heads/".length) }));
}

function pendingStatus(sha: string, branch: string, pid?: number): CiStatusRecord {
	return { sha, branch, workflow: CI_WORKFLOW, state: "pending", startedAt: new Date().toISOString(), pid };
}

function watchFailed(paths: CiGitPaths, sha: string, branch: string, error: unknown): void {
	writeCiStatus(
		paths,
		branch,
		{
			sha,
			branch,
			workflow: CI_WORKFLOW,
			state: "watch_failed",
			error: ciDiagnostic(error),
			completedAt: new Date().toISOString(),
		},
		sha,
	);
}

async function collectStatus(
	paths: CiGitPaths,
	sha: string,
	branch: string,
	signal: AbortSignal,
): Promise<CiStatusRecord | undefined> {
	const provider = new GithubActionsCiProvider(createCiCommandPort(paths.root));
	const store = new CiSourceStore(paths.statusDir, {
		onDiagnostic: (message) => process.stderr.write(`ci-status: ${message}\n`),
	});
	const repository = await provider.repository(signal);
	const collection = await provider.collect(sha, signal, ...ciSourceRunHistory(store.snapshot(), repository));
	store.retain(collection.events);
	const current = collection.current;
	if (!current) return undefined;
	if (current.status !== "completed")
		return {
			...pendingStatus(sha, branch, process.pid),
			runId: current.runId,
			runAttempt: current.runAttempt,
			runNumber: current.runNumber,
		};
	const event = collection.events.find((entry) => entry.eventId === current.eventId)!;
	return completedCiStatus(provider, { sha, branch }, current, event, signal);
}

export async function watch(sha: string, branch: string, root = process.cwd(), registered = false): Promise<void> {
	const paths = resolveCiGitPaths(root);
	if (registered) writeCiStatus(paths, branch, { state: "attach", sha, pid: process.pid });
	else writeCiStatus(paths, branch, pendingStatus(sha, branch, process.pid));
	const signal = new AbortController().signal;
	const provider = new GithubActionsCiProvider(createCiCommandPort(paths.root));
	try {
		const started = Date.now();
		for (;;) {
			const status = await collectStatus(paths, sha, branch, signal);
			if (!status) {
				const missing = missingCiRun(sha, branch, started, Date.now());
				if (missing) {
					writeCiStatus(paths, branch, missing, sha);
					return;
				}
				await delay(REGISTRATION_INTERVAL_MS);
				continue;
			}
			writeCiStatus(paths, branch, status, sha);
			if (status.state === "completed") return;
			try {
				await provider.waitForRun(status.runId!, signal);
			} catch {
				await delay(REGISTRATION_INTERVAL_MS);
			}
		}
	} catch (error) {
		watchFailed(paths, sha, branch, error);
	}
}

export async function reconcile(branch: string, root = process.cwd()): Promise<void> {
	const paths = resolveCiGitPaths(root);
	const previous = readCiStatus(branch, paths);
	if (!previous?.sha) return;
	const status = await collectStatus(paths, previous.sha, branch, new AbortController().signal);
	if (status?.state === "completed") writeCiStatus(paths, branch, { ...status, reconciledBy: "pi" }, previous.sha);
}

function startWatchers(paths: CiGitPaths, targets: readonly { sha: string; branch: string }[]): void {
	const launch = getStableSelfLaunchTarget();
	if (!launch) throw new Error("CI watcher cannot locate its packaged command entry point.");
	for (const { sha, branch } of targets) {
		mkdirSync(paths.statusDir, { recursive: true });
		// Registration precedes the remote push and detached startup. The interactive
		// source must know this pending subject before GitHub assigns its run number.
		writeCiStatus(paths, branch, pendingStatus(sha, branch));
		const log = openSync(join(paths.statusDir, `watch-${branch.replaceAll("/", "__")}.log`), "w");
		try {
			const child = spawn(
				launch.executable,
				[...launch.argsPrefix, CI_STATUS_COMMAND, REGISTERED_WATCH, sha, branch],
				{
					cwd: paths.root,
					detached: true,
					stdio: ["ignore", log, log],
					windowsHide: true,
					env: { ...process.env, ...launch.environment },
				},
			);
			child.on("error", (error) => watchFailed(paths, sha, branch, error));
			child.unref();
		} finally {
			closeSync(log);
		}
		process.stdout.write(
			`ci-status: watching ${CI_WORKFLOW} for ${branch} at ${sha.slice(0, 9)} (verdict lands in ${statusFile(branch, paths)})\n`,
		);
	}
}

export async function runCiStatusCommand(argv: readonly string[], root = process.cwd()): Promise<void> {
	const [command, ...rest] = argv[0] === CI_STATUS_COMMAND ? argv.slice(1) : argv;
	if ((command === "watch" || command === REGISTERED_WATCH) && rest.length === 2)
		return watch(rest[0], rest[1], root, command === REGISTERED_WATCH);
	if (command === "reconcile" && rest.length === 1) return reconcile(rest[0], root);
	const paths = resolveCiGitPaths(root);
	if (command === "show") {
		const branch = rest[0] ?? readCiHead(paths).branch;
		process.stdout.write(`${describeStatus(branch ? readCiStatus(branch, paths) : undefined)}\n`);
		return;
	}
	if (command === "pre-push") {
		const targets = prePushTargets(readFileSync(0, "utf8"));
		for (const { branch } of targets) {
			const previous = readCiStatus(branch, paths);
			if (previous?.state === "completed" && previous.conclusion !== "success")
				process.stdout.write(
					`ci-status: the last recorded ${CI_WORKFLOW} on ${branch} is red:\n${describeStatus(previous)}\n`,
				);
		}
		startWatchers(paths, targets);
		return;
	}
	throw new Error("usage: --ci-status <pre-push|watch <sha> <branch>|reconcile <branch>|show [branch]>");
}
