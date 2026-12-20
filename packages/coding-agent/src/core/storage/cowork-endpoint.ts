/** Startup and retention share the same ownership check for the session's local bridge. */
import { lstatSync, type Stats } from "node:fs";
import { createConnection } from "node:net";
import { withFileLock } from "../util/atomic-file.ts";

export const isCoworkPipe = (path: string) => process.platform === "win32" && path.startsWith("\\\\.\\pipe\\");

function isStaleSocket(path: string): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = createConnection({ path });
		const finish = (stale: boolean) => {
			socket.destroy();
			resolve(stale);
		};
		socket.setTimeout(250, () => finish(false));
		socket.once("connect", () => finish(false));
		socket.once("error", (e: NodeJS.ErrnoException) => finish(e.code === "ECONNREFUSED" || e.code === "ENOENT"));
	});
}

/** Never remove a new occupant between probing a stale socket and claiming or retiring the endpoint. */
export async function withIdleCoworkEndpoint(
	path: string,
	runDir: string,
	operation: (socket?: Stats) => void | Promise<void>,
): Promise<boolean> {
	const pipe = isCoworkPipe(path);
	return withFileLock(
		pipe ? runDir : path,
		async () => {
			const previous = pipe ? undefined : lstatSync(path, { throwIfNoEntry: false });
			if (previous && !previous.isSocket()) return false;
			if ((pipe || previous) && !(await isStaleSocket(path))) return false;
			if (previous) {
				const current = lstatSync(path, { throwIfNoEntry: false });
				if (!current?.isSocket() || previous.dev !== current.dev || previous.ino !== current.ino) return false;
			}
			await operation(previous);
			return true;
		},
		{ createParentDirectories: false },
	);
}
