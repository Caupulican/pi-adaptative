/**
 * Single root-session owner for managed cowork windows (lazygit diff panes and live preview bars).
 * Reuses one window per `(kind, repoOrWorktreePath)` and cascades Herdr -> tmux -> browser -> overlay.
 */

import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import type {
	CoworkSettings,
	CoworkVerdictEvent,
	CoworkVerdictKind,
	ManagedWindowBackendKind,
	ManagedWindowHandle,
	ManagedWindowKind,
	ManagedWindowSpec,
} from "../../kernel/cowork-contracts.ts";
import { type BoundedCommandRunner, runBoundedCommand, spawnProcess } from "../../utils/child-process.ts";
import { openBrowser } from "../../utils/open-browser.ts";
import { samePaneOccupant } from "../collaboration/backend.ts";
import { detectHerdrCallerContext, type HerdrCallerContext } from "../collaboration/backend-resolver.ts";
import {
	connectHerdrChannel,
	type HerdrEventChannel,
	subscribeHerdrPaneEvents,
} from "../collaboration/herdr-channel.ts";
import { herdrRecord, parseHerdrPane } from "../collaboration/herdr-codec.ts";
import { coworkRunDir, isCoworkOverlayName } from "../storage/agent-paths.ts";
import { type CoworkBridge, coworkTokenEquals, MAX_COWORK_PAYLOAD_BYTES, sendCoworkVerdict } from "./bridge.ts";
import { buildLazygitArgs, shSingleQuote, writeLazygitOverlay } from "./lazygit-overlay.ts";

interface DiffOpenCtx {
	id: string;
	key: string;
	repoPath: string;
	title: string;
	overlayPath: string;
	lgCmd: string;
	winEnv: Record<string, string>;
	layout: "split" | "tab";
	ratio: number;
}

interface ManagedEntry {
	handle: ManagedWindowHandle;
	key: string;
	herdrCaller?: HerdrCallerContext;
	unsubscribe?: () => void;
	previewServer?: Server;
}

export interface ManagedWindowManagerOptions {
	sessionId: string;
	agentDir?: string;
	bridge: CoworkBridge;
	getSettings?: () => CoworkSettings;
	piExecutable?: string;
	piArgsPrefix?: readonly string[];
	run?: BoundedCommandRunner;
	detectHerdr?: typeof detectHerdrCallerContext;
	connectHerdr?: typeof connectHerdrChannel;
	env?: NodeJS.ProcessEnv;
	openBrowser?: (url: string) => Promise<boolean>;
	onWindowClosed?: (handle: ManagedWindowHandle) => void;
	onWarning?: (message: string) => void;
}

const windowKey = (kind: ManagedWindowKind, path: string) => `${kind}::${resolve(path)}`;
const clampRatio = (v: number | undefined) =>
	typeof v === "number" && Number.isFinite(v) ? Math.max(0.2, Math.min(0.8, v)) : 0.45;
const envArgs = (env: Record<string, string>, flag: "--env" | "-e") =>
	Object.entries(env).flatMap(([k, v]) => [flag, `${k}=${v}`]);
const escapeHtml = (s: string) =>
	s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function makeHandle(
	id: string,
	kind: ManagedWindowKind,
	backend: ManagedWindowBackendKind,
	repoOrWorktreePath: string,
	title: string,
	extra: Partial<ManagedWindowHandle> = {},
): ManagedWindowHandle {
	return { id, kind, backend, repoOrWorktreePath, title, owned: true, openedAt: Date.now(), ...extra };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(payload));
}

function findBinaryOnPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
	const isWin = process.platform === "win32";
	const exts = isWin ? [".exe", ".cmd", ".bat", ""] : [""];
	for (const dir of (env.PATH ?? env.Path ?? "").split(isWin ? ";" : ":")) {
		if (!dir) continue;
		for (const ext of exts) {
			const candidate = join(dir, `${name}${ext}`);
			if (existsSync(candidate)) return candidate;
		}
	}
	return undefined;
}

function buildPreviewHtml(title: string, repoPath: string, token: string, hasRaw: boolean): string {
	const t = escapeHtml(title);
	const body = hasRaw
		? `<iframe src="/raw?token=${encodeURIComponent(token)}" sandbox="allow-scripts" style="width:100%;flex:1;border:0;background:#fff"></iframe>`
		: `<div style="padding:24px;color:#b8bec9">No preview file attached for ${escapeHtml(repoPath)}.</div>`;
	return `<!doctype html><html><head><meta charset="utf-8"><title>${t}</title>
<style>html,body{margin:0;height:100%;font-family:system-ui,sans-serif;background:#14171d;color:#e6eaf2;display:flex;flex-direction:column}.bar{display:flex;gap:8px;align-items:center;padding:8px 12px;background:#1d222b;border-bottom:1px solid #2d3442}.bar input{flex:1;min-width:160px;background:#11141a;color:#e6eaf2;border:1px solid #303746;border-radius:4px;padding:4px 8px}.bar button{background:#2a3140;color:#e6eaf2;border:1px solid #3d4659;border-radius:4px;padding:4px 10px;cursor:pointer}.ok{background:#1f4d3a!important;border-color:#2c7a59!important}.no{background:#5a2328!important;border-color:#8b333b!important}.st{font-size:12px;color:#93a0b5;margin-left:8px}</style></head><body>
<div class="bar"><strong>${t}</strong><input id="f" placeholder="File (for block/comment)" style="max-width:220px"/><input id="d" placeholder="Reason or note for block / comment"/><button class="ok" onclick="s('accept_all')">Accept All</button><button class="no" onclick="s('block')">Block</button><button onclick="s('comment')">Comment</button><button onclick="s('pause',1)">Pause/Resume</button><span class="st" id="st"></span></div>${body}
<script>const tok=${JSON.stringify(token)},repoRoot=${JSON.stringify(repoPath)};async function s(v,g){const d=document.getElementById('d').value,f=document.getElementById('f').value.trim();const r=await fetch('/verdict?token='+encodeURIComponent(tok),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({verdict:v,repoRoot,file:f||undefined,reason:v==='block'?d:undefined,note:v==='comment'?d:undefined,toggleHold:Boolean(g)})});const j=await r.json();document.getElementById('st').textContent=j.ok?'sent: '+(j.outcome?.verdict||v):'err: '+(j.error||'failed');}</script></body></html>`;
}

export class ManagedWindowManager {
	private readonly opts: ManagedWindowManagerOptions;
	private readonly sessionCoworkDir: string;
	private readonly env: NodeJS.ProcessEnv;
	private readonly run: BoundedCommandRunner;
	private readonly detectHerdr: typeof detectHerdrCallerContext;
	private readonly connectHerdr: typeof connectHerdrChannel;
	private readonly getSettings: () => CoworkSettings;
	private readonly entries = new Map<string, ManagedEntry>();
	private readonly keyToId = new Map<string, string>();
	private nextSeq = 1;
	private pending = Promise.resolve();
	private shutdown?: Promise<void>;

	constructor(opts: ManagedWindowManagerOptions) {
		this.opts = opts;
		this.sessionCoworkDir = coworkRunDir(opts.agentDir ?? join(homedir(), ".pi", "agent"), opts.sessionId);
		this.env = opts.env ?? process.env;
		this.run = opts.run ?? runBoundedCommand;
		this.detectHerdr = opts.detectHerdr ?? detectHerdrCallerContext;
		this.connectHerdr = opts.connectHerdr ?? connectHerdrChannel;
		this.getSettings = opts.getSettings ?? (() => ({ autoMode: "manual" }));
	}

	/** Window creation and teardown share one session directory. A close must observe every earlier open. */
	private enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.pending.then(operation);
		this.pending = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	private async runOk(cmd: string, args: string[], env: NodeJS.ProcessEnv, operation: "open" | "control" = "control") {
		const out = await this.run(cmd, args, { env, timeoutMs: operation === "open" ? 10000 : 5000 });
		if (operation === "open" && out.reason !== "not_found" && (out.reason !== "exited" || out.code === null))
			throw new Error(
				`Cowork ${cmd} pane creation was not confirmed (${out.reason}). Check the terminal before retrying.`,
			);
		return out.reason === "exited" && out.code === 0 ? out.stdout : undefined;
	}

	open(spec: ManagedWindowSpec): Promise<ManagedWindowHandle> {
		return this.enqueue(() => this.openWindow(spec));
	}

	private async openWindow(spec: ManagedWindowSpec): Promise<ManagedWindowHandle> {
		if (this.shutdown) throw new Error("Cowork window manager is disposed.");
		const repoPath = resolve(spec.repoOrWorktreePath);
		const key = windowKey(spec.kind, repoPath);
		const existingId = this.keyToId.get(key);
		const existing = existingId ? this.entries.get(existingId) : undefined;
		if (existing) {
			if ((await this.isEntryAlive(existing)) && this.entries.get(existing.handle.id) === existing) {
				if (existing.previewServer) return existing.handle;
				await this.focus(spec.kind, repoPath);
				if (this.entries.get(existing.handle.id) === existing) return existing.handle;
			}
			this.deregister(existing.handle.id);
		} else if (existingId) {
			this.keyToId.delete(key);
		}
		const id = `cw-${this.nextSeq++}`;
		const title = spec.title ?? (spec.kind === "preview" ? "Pi Preview" : "Pi Diff Cowork");
		const settings = this.getSettings();
		const preferred = spec.preferredBackend ?? settings.preferredBackend;
		const entry =
			spec.kind === "preview" || preferred === "browser"
				? await this.openBrowserWindow(id, key, spec, repoPath, title)
				: await this.openDiffWindow(id, key, repoPath, title, spec, preferred, settings);
		if (entry.handle.configurationOnly) return entry.handle;
		this.entries.set(id, entry);
		this.keyToId.set(key, id);
		return entry.handle;
	}

	private async openDiffWindow(
		id: string,
		key: string,
		repoPath: string,
		title: string,
		spec: ManagedWindowSpec,
		preferred: ManagedWindowBackendKind | undefined,
		settings: CoworkSettings,
	): Promise<ManagedEntry> {
		const overlayPath = await writeLazygitOverlay({
			sessionCoworkDir: this.sessionCoworkDir,
			repoPath,
			piExecutable: this.opts.piExecutable ?? process.execPath,
			piArgsPrefix: this.opts.piArgsPrefix ?? [],
			refreshIntervalSeconds: settings.refreshIntervalSeconds,
		});
		const lgArgs = buildLazygitArgs({ repoPath, overlayPath });
		const ctx: DiffOpenCtx = {
			id,
			key,
			repoPath,
			title,
			overlayPath,
			lgCmd: ["lazygit", ...lgArgs].map(shSingleQuote).join(" "),
			winEnv: this.opts.bridge.envForWindow(id),
			layout: spec.layout ?? settings.layout ?? "split",
			ratio: clampRatio(spec.splitRatio ?? settings.splitRatio),
		};
		const overlayEntry = (configurationOnly = true): ManagedEntry => ({
			key,
			handle: makeHandle(id, "diff", "overlay", repoPath, title, {
				overlayPath,
				owned: false,
				...(configurationOnly ? { configurationOnly: true } : {}),
			}),
		});
		if (preferred !== "overlay" && !findBinaryOnPath("lazygit", this.env)) {
			this.opts.onWarning?.(
				`lazygit not found on PATH; wrote cowork overlay config at ${overlayPath} without spawning a pane.`,
			);
			return overlayEntry();
		}
		const order: ManagedWindowBackendKind[] = preferred
			? [...new Set<ManagedWindowBackendKind>([preferred, "herdr", "tmux", "overlay"])]
			: ["herdr", "tmux", "overlay"];
		for (const backend of order) {
			if (backend === "overlay") break;
			const entry =
				backend === "herdr"
					? await this.tryOpenHerdr(ctx)
					: backend === "tmux"
						? await this.tryOpenTmux(ctx)
						: undefined;
			if (entry) return entry;
		}
		if (preferred !== "overlay" && (await this.trySpawnExternalTerminal(repoPath, lgArgs, ctx.winEnv)))
			return overlayEntry(false);
		if (preferred !== "overlay") {
			this.opts.onWarning?.(
				`No managed terminal backend (herdr, tmux, kitty, wezterm, alacritty, wt) available; cowork overlay written to ${overlayPath}.`,
			);
		}
		return overlayEntry();
	}

	private async trySpawnExternalTerminal(
		repoPath: string,
		lgArgs: readonly string[],
		winEnv: Record<string, string>,
	): Promise<boolean> {
		const candidates =
			process.platform === "win32"
				? [{ bin: "wt", args: ["-d", repoPath, "lazygit", ...lgArgs] }]
				: [
						{ bin: "kitty", args: ["--directory", repoPath, "lazygit", ...lgArgs] },
						{ bin: "wezterm", args: ["start", "--cwd", repoPath, "--", "lazygit", ...lgArgs] },
						{ bin: "alacritty", args: ["--working-directory", repoPath, "-e", "lazygit", ...lgArgs] },
					];
		for (const { bin, args } of candidates) {
			if (!findBinaryOnPath(bin, this.env)) continue;
			try {
				const child = spawnProcess(bin, args, {
					env: { ...this.env, ...winEnv },
					detached: true,
					stdio: "ignore",
					windowsHide: true,
				});
				const started = await new Promise<boolean>((ready) => {
					child.once("error", () => ready(false));
					child.once("spawn", () => ready(true));
				});
				if (started) {
					child.unref();
					return true;
				}
			} catch {}
		}
		return false;
	}

	private async isEntryAlive(entry: ManagedEntry): Promise<boolean> {
		if (entry.handle.backend !== "tmux" || !entry.handle.tmuxTarget) return true;
		const stdout = await this.runOk("tmux", ["list-panes", "-a", "-F", "#{pane_id}"], this.env);
		if (stdout === undefined) throw new Error("Cannot verify the existing cowork tmux pane.");
		return new Set(
			stdout
				.split("\n")
				.map((l) => l.trim())
				.filter(Boolean),
		).has(entry.handle.tmuxTarget);
	}

	private async tryOpenHerdr(ctx: DiffOpenCtx): Promise<ManagedEntry | undefined> {
		if (this.env.HERDR_ENV !== "1") return undefined;
		const detected = await this.detectHerdr(this.env, this.connectHerdr);
		if (detected.status !== "owned") return undefined;
		const { caller } = detected;
		const exe = caller.binPath ?? "herdr";
		const runEnv = { ...this.env, HERDR_SOCKET_PATH: caller.socketPath };
		const common = ["--cwd", ctx.repoPath, "--no-focus", ...envArgs(ctx.winEnv, "--env")];
		const baseArgs =
			ctx.layout === "tab"
				? ["tab", "create", "--workspace", caller.workspaceId, ...common]
				: ["pane", "split", caller.paneId, "--direction", "right", "--ratio", String(ctx.ratio), ...common];
		let stdout = await this.runOk(exe, baseArgs, runEnv, "open");
		if (stdout === undefined && ctx.layout === "split") {
			stdout = await this.runOk(
				exe,
				baseArgs.filter((arg, idx) => arg !== "--ratio" && baseArgs[idx - 1] !== "--ratio"),
				runEnv,
				"open",
			);
		}
		if (stdout === undefined) return undefined;
		// A successful create with a malformed reply may have opened a pane. Never replay it.
		const result = herdrRecord(herdrRecord(JSON.parse(stdout)).result);
		const parsedPane = parseHerdrPane(result.pane ?? result.root_pane);
		const handle = makeHandle(ctx.id, "diff", "herdr", ctx.repoPath, ctx.title, {
			paneId: parsedPane.paneId,
			terminalId: parsedPane.terminalId,
			workspaceId: parsedPane.workspaceId,
			tabId: parsedPane.tabId,
			overlayPath: ctx.overlayPath,
		});
		const controller = new AbortController();
		// The connection owns this signal for its entire lifetime. Only startup has a five-second deadline.
		const deadline = setTimeout(() => controller.abort(), 5000);
		let closed = false;
		let channel: HerdrEventChannel | undefined;
		let off: (() => void) | undefined;
		const unsubscribe = () => {
			off?.();
			channel?.close();
		};
		try {
			channel = await this.connectHerdr(caller.socketPath, controller.signal);
			off = channel.onEvent((raw) => {
				const ev = herdrRecord(raw);
				if (ev.event !== "pane_closed" && ev.event !== "pane_exited") return;
				if (herdrRecord(ev.data).pane_id === parsedPane.paneId) {
					closed = true;
					this.deregister(ctx.id);
				}
			});
			await subscribeHerdrPaneEvents(channel, parsedPane.paneId);
			const current = herdrRecord(await channel.request("pane.get", { pane_id: parsedPane.paneId }));
			if (!samePaneOccupant(parseHerdrPane(current.pane), parsedPane)) closed = true;
			if (!closed)
				await channel.request("pane.send_input", { pane_id: parsedPane.paneId, text: ctx.lgCmd, keys: ["enter"] });
			if (!closed) return { key: ctx.key, herdrCaller: caller, unsubscribe, handle };
			unsubscribe();
		} catch {
			unsubscribe();
			if (!closed) await this.closeOwnedHerdrPane(caller, handle);
		} finally {
			clearTimeout(deadline);
		}
		return undefined;
	}

	private async tryOpenTmux(ctx: DiffOpenCtx): Promise<ManagedEntry | undefined> {
		if (!this.env.TMUX?.trim()) return undefined;
		const pct = Math.max(20, Math.min(80, Math.round(ctx.ratio * 100)));
		const args = [
			...(ctx.layout === "tab" ? ["new-window"] : ["split-window", "-h"]),
			"-d",
			"-P",
			"-F",
			"#{pane_id}",
			...(ctx.layout === "tab" ? [] : ["-p", String(pct)]),
			"-c",
			ctx.repoPath,
			...envArgs(ctx.winEnv, "-e"),
			ctx.lgCmd,
		];
		const target = (await this.runOk("tmux", args, this.env, "open"))?.trim();
		if (target === undefined) return undefined;
		if (!/^%\d+$/.test(target)) throw new Error("tmux did not identify the new cowork pane. Check the terminal.");
		return {
			key: ctx.key,
			handle: makeHandle(ctx.id, "diff", "tmux", ctx.repoPath, ctx.title, {
				tmuxTarget: target,
				overlayPath: ctx.overlayPath,
			}),
		};
	}

	private async openBrowserWindow(
		id: string,
		key: string,
		spec: ManagedWindowSpec,
		repoPath: string,
		title: string,
	): Promise<ManagedEntry> {
		const previewToken = randomBytes(32).toString("hex");
		const candidate = spec.previewPath ? resolve(repoPath, spec.previewPath) : undefined;
		const rel = candidate ? relative(repoPath, candidate) : undefined;
		const rawPath =
			candidate && rel !== undefined && !rel.startsWith("..") && !rel.includes(":") && existsSync(candidate)
				? candidate
				: undefined;
		const server = createServer((req: IncomingMessage, res: ServerResponse) => {
			void this.handlePreviewRequest(req, res, previewToken, title, repoPath, rawPath, id).catch(() => {
				// A close can interrupt a pending request body while the preview server is being disposed.
				if (!res.destroyed && !res.headersSent)
					sendJson(res, 400, { ok: false, error: "Invalid preview request." });
			});
		});
		await new Promise<void>((resolveReady, rejectReady) => {
			server.once("error", rejectReady);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", rejectReady);
				resolveReady();
			});
		});
		const addr = server.address();
		const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/?token=${previewToken}`;
		void this.launchBrowser(url);
		return { key, previewServer: server, handle: makeHandle(id, spec.kind, "browser", repoPath, title, { url }) };
	}

	private async launchBrowser(url: string): Promise<boolean> {
		try {
			if (this.opts.openBrowser) return await this.opts.openBrowser(url);
			openBrowser(url);
			return true;
		} catch {
			return false;
		}
	}

	private async handlePreviewRequest(
		req: IncomingMessage,
		res: ServerResponse,
		expectedToken: string,
		title: string,
		repoPath: string,
		rawPath: string | undefined,
		windowId: string,
	): Promise<void> {
		const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
		const headerToken = typeof req.headers["x-pi-cowork-token"] === "string" ? req.headers["x-pi-cowork-token"] : "";
		if (!coworkTokenEquals(expectedToken, headerToken || parsed.searchParams.get("token") || "")) {
			return sendJson(res, 403, { ok: false, error: "Unauthorized preview token." });
		}
		if (parsed.pathname === "/raw" && rawPath) {
			try {
				const content = readFileSync(rawPath, "utf8");
				const type = /\.html?$/i.test(rawPath) ? "text/html" : "text/plain";
				res.writeHead(200, { "content-type": `${type}; charset=utf-8` });
				res.end(content);
			} catch {
				res.writeHead(404);
				res.end("Not found");
			}
			return;
		}
		if (parsed.pathname === "/verdict" && req.method === "POST") {
			const chunks: Buffer[] = [];
			let bytes = 0;
			for await (const chunk of req) {
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				bytes += buf.length;
				if (bytes > MAX_COWORK_PAYLOAD_BYTES) return sendJson(res, 413, { ok: false, error: "Payload too large." });
				chunks.push(buf);
			}
			try {
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Partial<CoworkVerdictEvent> & {
					toggleHold?: boolean;
				};
				const reply = await sendCoworkVerdict(
					{
						verdict: (body.verdict ?? "comment") as CoworkVerdictKind,
						repoRoot: body.repoRoot ?? repoPath,
						file: body.file,
						reason: body.reason,
						note: body.note,
						windowId,
						toggleHold: body.toggleHold,
						socketPath: this.opts.bridge.socketPath,
						token: this.opts.bridge.token,
					},
					this.env,
				);
				sendJson(res, reply.ok ? 200 : 400, reply);
			} catch {
				sendJson(res, 400, { ok: false, error: "Invalid verdict JSON." });
			}
			return;
		}
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(buildPreviewHtml(title, repoPath, expectedToken, Boolean(rawPath)));
	}

	private async focusHandle(entry: ManagedEntry): Promise<boolean> {
		if (entry.handle.backend === "herdr" && entry.herdrCaller && entry.handle.paneId) {
			const env = { ...this.env, HERDR_SOCKET_PATH: entry.herdrCaller.socketPath };
			return (
				(await this.runOk(entry.herdrCaller.binPath ?? "herdr", ["pane", "focus", entry.handle.paneId], env)) !==
				undefined
			);
		}
		if (entry.handle.backend === "tmux" && entry.handle.tmuxTarget) {
			return (await this.runOk("tmux", ["select-pane", "-t", entry.handle.tmuxTarget], this.env)) !== undefined;
		}
		return entry.handle.url ? this.launchBrowser(entry.handle.url) : false;
	}

	async focus(kind: ManagedWindowKind, repoOrWorktreePath: string): Promise<boolean> {
		if (this.shutdown) return false;
		const id = this.keyToId.get(windowKey(kind, repoOrWorktreePath));
		const entry = id ? this.entries.get(id) : undefined;
		if (!entry) return false;
		const ok = await this.focusHandle(entry);
		if (this.entries.get(entry.handle.id) !== entry) return false;
		if (ok) entry.handle = { ...entry.handle, lastFocusedAt: Date.now() };
		return ok;
	}

	list(): ManagedWindowHandle[] {
		return [...this.entries.values()].map((entry) => ({ ...entry.handle }));
	}

	status(): { windows: ManagedWindowHandle[]; activeCount: number } {
		const windows = this.list();
		return { windows, activeCount: windows.length };
	}

	private deregister(windowId: string): ManagedEntry | undefined {
		const entry = this.entries.get(windowId);
		if (!entry) return undefined;
		this.entries.delete(windowId);
		if (this.keyToId.get(entry.key) === windowId) this.keyToId.delete(entry.key);
		entry.unsubscribe?.();
		this.opts.onWindowClosed?.(entry.handle);
		return entry;
	}

	close(windowId: string): Promise<boolean> {
		if (this.shutdown) return Promise.resolve(false);
		return this.enqueue(() => this.closeWindow(windowId));
	}

	private async closeWindow(windowId: string, keepPane = false): Promise<boolean> {
		const entry = this.deregister(windowId);
		if (!entry) return false;
		if (entry.previewServer) {
			const server = entry.previewServer;
			await new Promise<void>((done) => {
				server.close(() => done());
				server.closeAllConnections?.();
			});
		}
		if (!entry.handle.owned || keepPane) return false;
		if (entry.handle.backend === "herdr" && entry.herdrCaller && entry.handle.paneId) {
			await this.closeOwnedHerdrPane(entry.herdrCaller, entry.handle);
		} else if (entry.handle.backend === "tmux" && entry.handle.tmuxTarget) {
			await this.run("tmux", ["kill-pane", "-t", entry.handle.tmuxTarget], { env: this.env, timeoutMs: 5000 });
		}
		return true;
	}

	private async closeOwnedHerdrPane(caller: HerdrCallerContext, handle: ManagedWindowHandle): Promise<void> {
		if (!handle.paneId || !handle.terminalId) return;
		const exe = caller.binPath ?? "herdr";
		const runEnv = { ...this.env, HERDR_SOCKET_PATH: caller.socketPath };
		// Verify exact pane+terminal occupant before closing so a foreign replacement is never killed.
		const stdout = await this.runOk(exe, ["pane", "get", handle.paneId], runEnv);
		if (stdout === undefined) return;
		try {
			const pane = parseHerdrPane(herdrRecord(herdrRecord(JSON.parse(stdout)).result).pane);
			if (!samePaneOccupant(pane, { paneId: handle.paneId, terminalId: handle.terminalId })) return;
		} catch {
			return;
		}
		await this.run(exe, ["pane", "close", handle.paneId], { env: runEnv, timeoutMs: 5000 });
	}

	closeAll(): Promise<void> {
		return this.shutdown ?? this.enqueue(() => this.closeWindows(false));
	}

	dispose(): Promise<void> {
		this.shutdown ??= this.enqueue(() => this.closeWindows(this.getSettings().keepOpenOnExit === true));
		return this.shutdown;
	}

	private async closeWindows(keepPanes: boolean): Promise<void> {
		const closed = await Promise.allSettled([...this.entries.keys()].map((id) => this.closeWindow(id, keepPanes)));
		for (const result of closed)
			if (result.status === "rejected")
				this.opts.onWarning?.(`Failed to close cowork window: ${String(result.reason)}`);
		if (keepPanes) return;
		try {
			if (!lstatSync(this.sessionCoworkDir, { throwIfNoEntry: false })?.isDirectory()) return;
			for (const file of readdirSync(this.sessionCoworkDir, { withFileTypes: true })) {
				if (file.isFile() && isCoworkOverlayName(file.name)) unlinkSync(join(this.sessionCoworkDir, file.name));
			}
			rmdirSync(this.sessionCoworkDir);
		} catch {}
	}
}
