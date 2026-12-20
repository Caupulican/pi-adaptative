/**
 * Per-session Unix-socket bridge (`CoworkBridge`) and fast CLI client (`sendCoworkVerdict`)
 * for live cowork verdicts from managed lazygit panes and preview bars.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { CoworkVerdictEvent, CoworkVerdictKind, CoworkVerdictOutcome } from "../../kernel/cowork-contracts.ts";
import { computeFileDiffHashSync } from "./lazygit-overlay.ts";
import { normalizeCoworkRelPath } from "./review-state.ts";

export const COWORK_SOCKET_ENV = "PI_COWORK_SOCKET";
export const COWORK_TOKEN_ENV = "PI_COWORK_TOKEN";
export const COWORK_WINDOW_ID_ENV = "PI_COWORK_WINDOW_ID";
export const MAX_COWORK_PAYLOAD_BYTES = 16 * 1024;

const verdictKindSchema = Type.Union([
	Type.Literal("accept"),
	Type.Literal("accept_all"),
	Type.Literal("block"),
	Type.Literal("comment"),
	Type.Literal("pause"),
	Type.Literal("resume"),
]);

const coworkVerdictPayloadSchema = Type.Object(
	{
		token: Type.String({ minLength: 1, maxLength: 256 }),
		verdict: verdictKindSchema,
		repoRoot: Type.String({ minLength: 1, maxLength: 4096 }),
		worktreePath: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
		file: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
		diffHash: Type.Optional(Type.String({ maxLength: 128 })),
		reason: Type.Optional(Type.String({ maxLength: 4096 })),
		note: Type.Optional(Type.String({ maxLength: 4096 })),
		agentId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
		windowId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
		toggleHold: Type.Optional(Type.Boolean()),
		at: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
	},
	{ additionalProperties: false },
);

type WireVerdictPayload = Static<typeof coworkVerdictPayloadSchema>;

export function coworkSocketPath(agentDir: string, sessionId: string): string {
	const safeId = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "session";
	return process.platform === "win32"
		? `\\\\.\\pipe\\pi-cowork-${safeId}`
		: join(agentDir, "run", `cowork-${safeId}.sock`);
}

const isNamedPipe = (socketPath: string) => process.platform === "win32" && socketPath.startsWith("\\\\.\\pipe\\");

function constantTimeEquals(expected: string, actual: string): boolean {
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(actual, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

function unlinkSocketIfPresent(socketPath: string): void {
	try {
		if (lstatSync(socketPath).isSymbolicLink()) {
			throw new Error(`Refusing to unlink symlink at cowork socket path: ${socketPath}`);
		}
		unlinkSync(socketPath);
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
		throw error;
	}
}

function tryCleanupSocket(socketPath: string): void {
	if (isNamedPipe(socketPath)) return;
	try {
		unlinkSocketIfPresent(socketPath);
	} catch {}
}

export type CoworkVerdictHandler =
	| ((event: CoworkVerdictEvent) => CoworkVerdictOutcome | undefined)
	| ((event: CoworkVerdictEvent) => Promise<CoworkVerdictOutcome | undefined>)
	| ((event: CoworkVerdictEvent) => void)
	| ((event: CoworkVerdictEvent) => Promise<void>);

export interface CoworkBridgeOptions {
	agentDir: string;
	sessionId: string;
	socketPath?: string;
	onVerdict: CoworkVerdictHandler;
	isHeld?: () => boolean;
}

export interface CoworkBridgeReply {
	ok: boolean;
	error?: string;
	outcome?: CoworkVerdictOutcome;
}

/** Owns one authenticated local Unix domain socket receiving cowork verdicts for a root session. */
export class CoworkBridge {
	readonly socketPath: string;
	readonly token: string;
	private readonly server: Server;
	private readonly sockets: Set<Socket>;
	private readonly onExit: () => void;
	private closed = false;

	private constructor(socketPath: string, token: string, server: Server, sockets: Set<Socket>) {
		this.socketPath = socketPath;
		this.token = token;
		this.server = server;
		this.sockets = sockets;
		this.onExit = () => tryCleanupSocket(this.socketPath);
		process.on("exit", this.onExit);
	}

	static async start(options: CoworkBridgeOptions): Promise<CoworkBridge> {
		const socketPath = options.socketPath ?? coworkSocketPath(options.agentDir, options.sessionId);
		const namedPipe = isNamedPipe(socketPath);
		if (!namedPipe) {
			const dir = dirname(socketPath);
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			if (lstatSync(dir).isSymbolicLink()) throw new Error(`Cowork socket directory cannot be a symlink: ${dir}`);
			unlinkSocketIfPresent(socketPath);
		}
		const token = randomBytes(32).toString("hex");
		const sockets = new Set<Socket>();
		const server = createServer((socket) => {
			sockets.add(socket);
			socket.setEncoding("utf8");
			let buffer = "";
			let handled = false;
			const respond = (reply: CoworkBridgeReply) => {
				if (handled) return;
				handled = true;
				try {
					socket.end(`${JSON.stringify(reply)}\n`);
				} catch {
					socket.destroy();
				}
			};
			const timer = setTimeout(() => {
				respond({ ok: false, error: "Request timed out." });
				socket.destroy();
			}, 3000);
			timer.unref();
			const drop = () => {
				clearTimeout(timer);
				sockets.delete(socket);
			};
			socket.once("close", drop);
			socket.on("error", drop);
			socket.on("data", (chunk: string) => {
				if (handled) return;
				buffer += chunk;
				if (Buffer.byteLength(buffer, "utf8") > MAX_COWORK_PAYLOAD_BYTES) {
					respond({ ok: false, error: "Payload exceeds 16 KiB limit." });
					socket.destroy();
					return;
				}
				const newline = buffer.indexOf("\n");
				if (newline < 0) return;
				void handleWirePayload(buffer.slice(0, newline), token, options).then(respond, (error) =>
					respond({ ok: false, error: error instanceof Error ? error.message : String(error) }),
				);
			});
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socketPath, () => {
				server.off("error", reject);
				resolve();
			});
		});
		if (!namedPipe && process.platform !== "win32") chmodSync(socketPath, 0o600);
		return new CoworkBridge(socketPath, token, server, sockets);
	}

	envForWindow(windowId?: string): Record<string, string> {
		return {
			[COWORK_SOCKET_ENV]: this.socketPath,
			[COWORK_TOKEN_ENV]: this.token,
			...(windowId ? { [COWORK_WINDOW_ID_ENV]: windowId } : {}),
		};
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		process.off("exit", this.onExit);
		for (const socket of this.sockets) socket.destroy();
		this.sockets.clear();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
		tryCleanupSocket(this.socketPath);
	}
}

async function handleWirePayload(
	line: string,
	expectedToken: string,
	options: Pick<CoworkBridgeOptions, "onVerdict" | "isHeld">,
): Promise<CoworkBridgeReply> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return { ok: false, error: "Invalid JSON payload." };
	}
	if (!Value.Check(coworkVerdictPayloadSchema, parsed)) {
		return { ok: false, error: "Invalid cowork verdict payload schema." };
	}
	const payload: WireVerdictPayload = parsed;
	if (!constantTimeEquals(expectedToken, payload.token)) return { ok: false, error: "Unauthorized cowork token." };
	if (payload.repoRoot.includes("\0") || payload.worktreePath?.includes("\0")) {
		return { ok: false, error: "Invalid repository path." };
	}
	const normalizedFile = payload.file !== undefined ? normalizeCoworkRelPath(payload.file) : undefined;
	if (payload.file !== undefined && !normalizedFile) return { ok: false, error: "Invalid or traversing file path." };
	if ((payload.verdict === "accept" || payload.verdict === "block") && !normalizedFile) {
		return { ok: false, error: `Verdict "${payload.verdict}" requires a file path.` };
	}
	const verdict: CoworkVerdictKind =
		payload.toggleHold && options.isHeld ? (options.isHeld() ? "resume" : "pause") : payload.verdict;
	const diffHash =
		payload.diffHash?.trim() ||
		(verdict === "block" && normalizedFile ? computeFileDiffHashSync(payload.repoRoot, normalizedFile) : undefined);
	const event: CoworkVerdictEvent = {
		verdict,
		repoRoot: payload.repoRoot,
		...(payload.worktreePath ? { worktreePath: payload.worktreePath } : {}),
		...(normalizedFile ? { file: normalizedFile } : {}),
		...(diffHash ? { diffHash } : {}),
		...(payload.reason ? { reason: payload.reason } : {}),
		...(payload.note ? { note: payload.note } : {}),
		...(payload.agentId ? { agentId: payload.agentId } : {}),
		...(payload.windowId ? { windowId: payload.windowId } : {}),
		at: payload.at ?? Date.now(),
	};
	const raw: unknown = await options.onVerdict(event);
	const outcome = raw && typeof raw === "object" ? (raw as CoworkVerdictOutcome) : undefined;
	return { ok: true, ...(outcome ? { outcome } : {}) };
}

export interface SendCoworkVerdictInput {
	verdict: CoworkVerdictKind;
	repoRoot: string;
	worktreePath?: string;
	file?: string;
	diffHash?: string;
	reason?: string;
	note?: string;
	agentId?: string;
	windowId?: string;
	toggleHold?: boolean;
	socketPath?: string;
	token?: string;
	timeoutMs?: number;
}

/** Sends one authenticated verdict line over the session's cowork Unix socket. */
export async function sendCoworkVerdict(
	input: SendCoworkVerdictInput,
	env: NodeJS.ProcessEnv = process.env,
): Promise<CoworkBridgeReply> {
	const socketPath = input.socketPath ?? env[COWORK_SOCKET_ENV]?.trim();
	const token = input.token ?? env[COWORK_TOKEN_ENV]?.trim();
	if (!socketPath || !token) return { ok: false, error: `Missing ${COWORK_SOCKET_ENV} or ${COWORK_TOKEN_ENV}.` };
	if (input.file !== undefined && !normalizeCoworkRelPath(input.file)) {
		return { ok: false, error: "Invalid or traversing file path." };
	}
	const { socketPath: _s, token: _t, timeoutMs = 3000, ...fields } = input;
	const windowId = fields.windowId ?? env[COWORK_WINDOW_ID_ENV];
	const encoded = `${JSON.stringify({ token, ...fields, ...(windowId ? { windowId } : {}), at: Date.now() })}\n`;
	if (Buffer.byteLength(encoded, "utf8") > MAX_COWORK_PAYLOAD_BYTES) {
		return { ok: false, error: "Verdict payload exceeds 16 KiB limit." };
	}
	return new Promise<CoworkBridgeReply>((resolve) => {
		const socket = connect(socketPath);
		let buffer = "";
		let settled = false;
		const finish = (reply: CoworkBridgeReply) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(reply);
		};
		const timer = setTimeout(() => finish({ ok: false, error: "Cowork bridge timed out." }), timeoutMs);
		timer.unref();
		socket.setEncoding("utf8");
		socket.once("connect", () => socket.write(encoded));
		socket.on("error", (error) => finish({ ok: false, error: `Cowork bridge error: ${error.message}` }));
		socket.on("close", () => finish({ ok: false, error: "Cowork bridge closed without reply." }));
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			try {
				finish(JSON.parse(buffer.slice(0, newline)) as CoworkBridgeReply);
			} catch {
				finish({ ok: false, error: "Malformed reply from cowork bridge." });
			}
		});
	});
}

const FLAG_TO_FIELD: Record<string, keyof SendCoworkVerdictInput> = {
	"--verdict": "verdict",
	"--repo": "repoRoot",
	"--worktree": "worktreePath",
	"--file": "file",
	"--diff-hash": "diffHash",
	"--reason": "reason",
	"--note": "note",
	"--agent-id": "agentId",
	"--window-id": "windowId",
};

export function parseCoworkVerdictArgs(
	argv: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): SendCoworkVerdictInput | { error: string } {
	const fields: Record<string, unknown> = { repoRoot: process.cwd() };
	if (env[COWORK_WINDOW_ID_ENV]) fields.windowId = env[COWORK_WINDOW_ID_ENV];
	for (let i = 0; i < argv.length; i++) {
		const raw = argv[i] ?? "";
		const eq = raw.indexOf("=");
		const key = eq >= 0 ? raw.slice(0, eq) : raw;
		if (key === "--toggle-hold") {
			fields.toggleHold = true;
			continue;
		}
		const field = FLAG_TO_FIELD[key];
		if (!field) return { error: `Unknown flag: ${key}` };
		const value = eq >= 0 ? raw.slice(eq + 1) : argv[++i];
		if (value === undefined) return { error: `Missing value for ${key}.` };
		fields[field] = value;
	}
	if (!Value.Check(verdictKindSchema, fields.verdict)) {
		return { error: "Required --verdict must be one of: accept, accept_all, block, comment, pause, resume." };
	}
	return fields as unknown as SendCoworkVerdictInput;
}

/** CLI entry point for `pi --cowork-verdict ...`; avoids booting main session graph. */
export async function runCoworkVerdictCommand(
	argv: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
	const parsed = parseCoworkVerdictArgs(argv, env);
	if ("error" in parsed) {
		process.stderr.write(`${parsed.error}\n`);
		return 1;
	}
	const reply = await sendCoworkVerdict(parsed, env);
	if (!reply.ok) {
		process.stderr.write(`${reply.error ?? "Cowork verdict rejected."}\n`);
		return 1;
	}
	process.stdout.write(`cowork: ${reply.outcome?.verdict ?? parsed.verdict}\n`);
	return 0;
}
