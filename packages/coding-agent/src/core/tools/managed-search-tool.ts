/** Managed search provisioning and bounded subprocess collection for local search tools. */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { waitForChildProcessWithTermination } from "../../utils/child-process.ts";
import {
	ensureToolWithDiagnostics,
	formatManagedToolProvisioningFailure,
	getToolPath,
	type ManagedToolName,
	type ManagedToolResolver,
} from "../../utils/tools-manager.ts";
import { awaitSearchRead, withSearchSubprocessSlot } from "./search-tool-runtime.ts";

export interface ManagedSearchToolOptions {
	/** Managed-tool provisioning adapter. Defaults to Pi's diagnostic-preserving resolver. */
	managedToolResolver?: ManagedToolResolver;
}

export function resolveInstalledSearchTool(tool: ManagedToolName): string {
	const path = getToolPath(tool, { installedOnly: true });
	if (!path) throw new Error(`Installed ${tool} is unavailable; investigation does not install tools`);
	return path;
}

/** One provisioning boundary shared by local search tools; unavailable results always retain their cause. */
export async function resolveManagedSearchTool(
	tool: ManagedToolName,
	resolver: ManagedToolResolver = ensureToolWithDiagnostics,
): Promise<string> {
	const resolution = await resolver(tool, true);
	if (resolution.status === "unavailable") {
		throw new Error(formatManagedToolProvisioningFailure(tool, resolution));
	}
	return resolution.path;
}

const SEARCH_PROCESS_TIMEOUT_MS = 5 * 60_000;

/** Keep the pool slot until process termination and close every line reader and abort listener. */
export function runManagedSearchTool(
	tool: ManagedToolName,
	args: string[],
	onLine: (line: string, stop: () => void) => void,
	options: ManagedSearchToolOptions & { signal?: AbortSignal },
) {
	const { signal } = options;
	return awaitSearchRead(signal, () =>
		withSearchSubprocessSlot(async () => {
			const executable = await resolveManagedSearchTool(tool, options.managedToolResolver);
			if (signal?.aborted) throw new Error("Operation aborted");
			const child = spawn(executable, args, {
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"],
			});
			const lines = createInterface({ input: child.stdout });
			const termination = new AbortController();
			const stop = () => termination.abort();
			if (signal?.aborted) stop();
			else signal?.addEventListener("abort", stop, { once: true });
			let stderr = "";
			child.stderr.on("data", (chunk) => {
				stderr += chunk.toString();
			});
			let lineError: Error | undefined;
			lines.on("line", (line) => {
				if (termination.signal.aborted) return;
				try {
					onLine(line, stop);
				} catch (error) {
					lineError = error instanceof Error ? error : new Error(String(error));
					stop();
				}
			});
			try {
				const terminal = await waitForChildProcessWithTermination(child, {
					signal: termination.signal,
					timeoutMs: SEARCH_PROCESS_TIMEOUT_MS,
					killGraceMs: 1_000,
				});
				if (lineError) throw lineError;
				if (terminal.reason === "timeout")
					throw new Error(`${tool === "rg" ? "ripgrep" : tool} timed out after ${SEARCH_PROCESS_TIMEOUT_MS}ms`);
				return { code: terminal.code, stderr };
			} finally {
				lines.close();
				signal?.removeEventListener("abort", stop);
			}
		}, signal),
	);
}
