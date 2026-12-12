/** Run one managed-tool lookup policy with either a synchronous caller or cancellable terminal probes. */
import { spawnSync } from "node:child_process";
import { type BoundedCommandResult, runBoundedCommand } from "./child-process.ts";

const COMMAND_PROBE_TIMEOUT_MS = 5_000;
interface VersionReport {
	code: number | null;
	output: string | undefined;
}

export type ToolVersionChecks<T> = Generator<string, T, VersionReport | undefined>;

/** Only these probes belong to the terminal. A shared download can have other consumers. */
export interface ManagedToolProbes {
	readonly signal: AbortSignal;
	onDiagnostic(message: string): void;
	track(probe: Promise<unknown>): void;
}

function report(code: number | null, stdout: string, stderr: string): VersionReport {
	return { code, output: (stdout + stderr).trim() || undefined };
}

export function readToolVersion(command: string, args: readonly string[] = ["--version"]): VersionReport | undefined {
	try {
		const result = spawnSync(command, args, {
			encoding: "utf8",
			timeout: COMMAND_PROBE_TIMEOUT_MS,
			windowsHide: true,
		});
		return result.error ? undefined : report(result.status, result.stdout ?? "", result.stderr ?? "");
	} catch {
		return undefined;
	}
}

export function runVersionChecksSync<T>(checks: ToolVersionChecks<T>): T {
	let step = checks.next();
	while (!step.done) step = checks.next(readToolVersion(step.value));
	return step.value;
}

export function runVersionChecks<T>(checks: ToolVersionChecks<T>, probes?: ManagedToolProbes): T | Promise<T> {
	if (!probes) return runVersionChecksSync(checks);
	const task = runAsyncVersionChecks(checks, probes);
	probes.track(task);
	return task;
}

async function runAsyncVersionChecks<T>(
	checks: ToolVersionChecks<T>,
	{ signal, onDiagnostic }: ManagedToolProbes,
): Promise<T> {
	signal.throwIfAborted();
	let step = checks.next();
	while (!step.done) {
		let result: BoundedCommandResult;
		try {
			result = await runBoundedCommand(step.value, ["--version"], {
				timeoutMs: COMMAND_PROBE_TIMEOUT_MS,
				signal,
				onDiagnostic,
			});
			signal.throwIfAborted();
		} catch (error) {
			// Resume inside the lookup so a staged binary always runs its cleanup.
			step = checks.throw(error);
			continue;
		}
		step = checks.next(result.reason === "exited" ? report(result.code, result.stdout, result.stderr) : undefined);
	}
	return step.value;
}
