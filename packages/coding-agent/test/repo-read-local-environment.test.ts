import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { createRepoReadTool } from "../src/core/tools/repo-read.ts";
import type { spawnProcess } from "../src/utils/child-process.ts";

it("keeps the ordinary Git reader from fetching or using transports", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "repo-read-local-"));
	let observed: NodeJS.ProcessEnv | undefined;
	const spawn: typeof spawnProcess = ((_file, _args, options) => {
		observed = options?.env;
		const child = Object.assign(new EventEmitter(), {
			stdout: new PassThrough(),
			stderr: new PassThrough(),
			exitCode: null as number | null,
			signalCode: null,
		});
		queueMicrotask(() => {
			child.exitCode = 0;
			child.emit("exit", 0, null);
			child.emit("close", 0, null);
		});
		return child as unknown as ReturnType<typeof spawnProcess>;
	}) as typeof spawnProcess;
	try {
		const tool = createRepoReadTool(cwd, {
			spawn,
			environment: () => ({ GIT_NO_LAZY_FETCH: "0", GIT_ALLOW_PROTOCOL: "https" }),
		});
		await tool.execute("git-read", { action: "status" });
		expect(observed).toMatchObject({ GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" });
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
