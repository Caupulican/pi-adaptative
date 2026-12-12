import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";

const DEFAULT_MAX_LINE_CHARACTERS = 32 * 1024 * 1024;

function createBoundedLineDecoder(onLine, maxLineCharacters) {
	if (!Number.isSafeInteger(maxLineCharacters) || maxLineCharacters <= 0) {
		throw new Error(`maxLineCharacters must be a positive safe integer, got ${maxLineCharacters}`);
	}
	let fragments = [];
	let fragmentCharacters = 0;

	function ensureCapacity(additionalCharacters) {
		if (fragmentCharacters + additionalCharacters <= maxLineCharacters) return;
		throw new Error(`Pi RPC output line exceeded ${maxLineCharacters} characters`);
	}

	function append(fragment) {
		if (!fragment) return;
		ensureCapacity(fragment.length);
		fragments.push(fragment);
		fragmentCharacters += fragment.length;
	}

	function emit(finalFragment) {
		ensureCapacity(finalFragment.length);
		let line;
		if (fragments.length === 0) {
			line = finalFragment;
		} else {
			fragments.push(finalFragment);
			line = fragments.join("");
		}
		fragments = [];
		fragmentCharacters = 0;
		if (line) onLine(line);
	}

	return (chunk) => {
		let start = 0;
		while (start < chunk.length) {
			const newline = chunk.indexOf("\n", start);
			if (newline === -1) {
				append(chunk.slice(start));
				return;
			}
			emit(chunk.slice(start, newline));
			start = newline + 1;
		}
	};
}

function parseJsonLine(line) {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

export async function readJsonIfExists(filePath) {
	try {
		return JSON.parse(await readFile(filePath, "utf8"));
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return {};
		throw error;
	}
}

export function handleAcceptanceHelpFlag(arg, usage, exit = process.exit) {
	if (arg !== "--help" && arg !== "-h") return false;
	usage();
	exit(0);
	return true;
}

export function parseModelRef(input) {
	if (input.includes("/")) {
		const [provider, ...modelParts] = input.split("/");
		return { provider, model: modelParts.join("/"), ref: input };
	}
	return { provider: "ollama", model: input, ref: `ollama/${input}` };
}

/**
 * Parses argv for the common single-model acceptance-script flags: --help/-h (via `usage`) and a
 * single --model <ref> flag (last one wins, defaulting to `defaultModelRef`). Any other argument
 * is offered to `handleExtra(arg, index, argv)`, which must return the index to resume from when
 * it consumes the argument (`index` itself, or `index + 1`/beyond for a flag with a value), or
 * `undefined` for an argument it does not recognize either, which throws "Unknown argument".
 */
export function parseSingleModelFlag(argv, usage, defaultModelRef, handleExtra) {
	let modelRef = defaultModelRef;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (handleAcceptanceHelpFlag(arg, usage)) continue;
		if (arg === "--model" && argv[index + 1]) {
			modelRef = argv[++index];
			continue;
		}
		const resumeIndex = handleExtra?.(arg, index, argv);
		if (resumeIndex !== undefined) {
			index = resumeIndex;
			continue;
		}
		throw new Error(`Unknown argument: ${arg}`);
	}
	return modelRef;
}

export function startPiAcceptanceRpc({
	root,
	provider,
	model,
	agentDir,
	sessionDir,
	timeoutMs,
	maxLineCharacters = DEFAULT_MAX_LINE_CHARACTERS,
	spawnProcess = spawn,
	stderr = process.stderr,
}) {
	const events = [];
	const waits = new Set();
	let failure;
	let closing = false;
	let exited = false;
	let closePromise;
	const child = spawnProcess(
		path.join(root, "pi-test.sh"),
		[
			"--mode",
			"rpc",
			"--provider",
			provider,
			"--model",
			model,
			"--session-dir",
			sessionDir,
			"--system-prompt",
			"",
			"--no-extensions",
		],
		{
			cwd: root,
			env: {
				...process.env,
				PI_CODING_AGENT_DIR: agentDir,
				PI_CODING_AGENT_SESSION_DIR: sessionDir,
				PI_ADAPTATIVE_CODING_AGENT_DIR: agentDir,
				PI_ADAPTATIVE_CODING_AGENT_SESSION_DIR: sessionDir,
			},
			stdio: ["pipe", "pipe", "pipe"],
		},
	);

	function removeWait(wait) {
		clearTimeout(wait.timer);
		waits.delete(wait);
	}

	function fail(value) {
		if (failure) return;
		failure = value instanceof Error ? value : new Error(String(value));
		for (const wait of [...waits]) {
			removeWait(wait);
			wait.reject(failure);
		}
	}

	function publish(event) {
		events.push(event);
		for (const wait of [...waits]) {
			let matches;
			try {
				matches = wait.predicate(event);
			} catch (error) {
				removeWait(wait);
				wait.reject(error);
				continue;
			}
			if (!matches) continue;
			removeWait(wait);
			wait.resolve(event);
		}
	}

	const decode = createBoundedLineDecoder((line) => {
		const event = parseJsonLine(line);
		if (event) publish(event);
	}, maxLineCharacters);
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		try {
			decode(chunk);
		} catch (error) {
			child.stdout.pause();
			fail(error);
		}
	});
	child.stdout.on("error", fail);
	child.stderr.on("data", (chunk) => stderr.write(chunk));
	child.once("error", fail);
	child.once("exit", (code, signal) => {
		exited = true;
		if (closing) return;
		fail(new Error(`Pi RPC exited before acceptance completed (code ${code ?? "-"}, signal ${signal ?? "-"})`));
	});

	function waitForEvent(predicate, description, requestedTimeoutMs = timeoutMs, startIndex = 0) {
		for (let index = startIndex; index < events.length; index++) {
			try {
				if (predicate(events[index])) return Promise.resolve(events[index]);
			} catch (error) {
				return Promise.reject(error);
			}
		}
		if (failure) return Promise.reject(failure);
		return new Promise((resolve, reject) => {
			const wait = { predicate, resolve, reject, timer: undefined };
			wait.timer = setTimeout(() => {
				removeWait(wait);
				reject(new Error(`Timed out waiting for ${description}`));
			}, requestedTimeoutMs);
			waits.add(wait);
		});
	}

	return {
		events,
		async request(command, responseTimeout = timeoutMs, targetRef) {
			const startIndex = events.length;
			child.stdin.write(`${JSON.stringify(command)}\n`);
			const scope = targetRef ? ` for ${targetRef}` : "";
			const label = command.type === "prompt" ? "prompt preflight" : command.type;
			const response = await waitForEvent(
				(event) => event.id === command.id && event.type === "response" && event.command === command.type,
				`${label} response${scope}`,
				responseTimeout,
				startIndex,
			);
			if (!response.success) throw new Error(response.error || `${targetRef ? command.type : label} failed${scope}`);
			return { startIndex, data: response.data };
		},
		waitForEvent,
		close: ({ graceMs = 5_000 } = {}) => {
			if (closePromise) return closePromise;
			closing = true;
			if (exited || typeof child.exitCode === "number" || typeof child.signalCode === "string") {
				child.stdin.end();
				closePromise = Promise.resolve();
				return closePromise;
			}
			closePromise = new Promise((resolve) => {
				let termTimer;
				let killTimer;
				let forceResolveTimer;
				const finish = () => {
					clearTimeout(termTimer);
					clearTimeout(killTimer);
					clearTimeout(forceResolveTimer);
					child.removeListener("exit", finish);
					resolve();
				};
				child.once("exit", finish);
				const eofGraceMs = Math.min(500, Math.max(1, Math.floor(graceMs / 2)));
				termTimer = setTimeout(() => {
					child.kill("SIGTERM");
					killTimer = setTimeout(() => {
						child.kill("SIGKILL");
						forceResolveTimer = setTimeout(finish, Math.max(100, Math.min(1_000, graceMs)));
						forceResolveTimer.unref?.();
					}, graceMs);
					killTimer.unref?.();
				}, eofGraceMs);
				termTimer.unref?.();
				child.stdin.end();
			});
			return closePromise;
		},
	};
}

export async function prepareAcceptanceDirs(scratch) {
	const agentDir = path.join(scratch, "agent");
	const sessionDir = path.join(scratch, "sessions");
	await mkdir(agentDir, { recursive: true });
	await mkdir(sessionDir, { recursive: true });
	return { agentDir, sessionDir };
}

/** A single prompt in an isolated RPC process. Snapshot the turn before shutdown can add events. */
export async function runPiAcceptanceTurn(options, { id, message, description, earlyEnd }) {
	const rpc = startPiAcceptanceRpc(options);
	try {
		const { startIndex } = await rpc.request({ id, type: "prompt", message }, 60_000);
		await rpc.waitForEvent(
			(event) => event.type === "agent_end" || earlyEnd?.(event),
			description,
			options.timeoutMs,
			startIndex,
		);
		return rpc.events.slice(startIndex);
	} finally {
		await rpc.close();
	}
}
