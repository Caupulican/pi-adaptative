/**
 * Single root-session owner for managed cowork windows (lazygit diff panes and live preview bars).
 * Reuses one window per `(kind, repoOrWorktreePath)` and cascades Herdr -> tmux -> browser -> overlay.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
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
import { samePaneOccupant } from "../collaboration/backend.ts";
import { detectHerdrCallerContext, type HerdrCallerContext } from "../collaboration/backend-resolver.ts";
import {
	connectHerdrChannel,
	type HerdrEventChannel,
	subscribeHerdrPaneEvents,
} from "../collaboration/herdr-channel.ts";
import { herdrRecord, parseHerdrPane } from "../collaboration/herdr-codec.ts";
import { type CoworkBridge, MAX_COWORK_PAYLOAD_BYTES, sendCoworkVerdict } from "./bridge.ts";
import { buildLazygitArgs, shSingleQuote, writeLazygitOverlay } from "./lazygit-overlay.ts";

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
}

const windowKey = (kind: ManagedWindowKind, path: string) => `${kind}::${resolve(path)}`;
const clampRatio = (v: number | undefined) =>
	typeof v === "number" && Number.isFinite(v) ? Math.max(0.2, Math.min(0.8, v)) : 0.45;
const envArgs = (env: Record<string, string>, flag: "--env" | "-e") =>
	Object.entries(env).flatMap(([k, v]) => [flag, `${k}=${v}`]);
const escapeHtml = (s: string) =>
	s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function tokenEquals(expected: string, actual: string): boolean {
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(actual, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

function buildPreviewHtml(title: string, repoPath: string, token: string, hasRaw: boolean): string {
	const t = escapeHtml(title);
	const body = hasRaw
		? `<iframe src="/raw?token=${encodeURIComponent(token)}" sandbox="allow-scripts" style="width:100%;flex:1;border:0;background:#fff"></iframe>`
		: `<div style="padding:24px;color:#b8bec9">No preview file attached for ${escapeHtml(repoPath)}.</div>`;
	return `<!doctype html><html><head><meta charset="utf-8"><title>${t}</title>
<style>html,body{margin:0;height:100%;font-family:system-ui,sans-serif;background:#14171d;color:#e6eaf2;display:flex;flex-direction:column}
.bar{display:flex;gap:8px;align-items:center;padding:8px 12px;background:#1d222b;border-bottom:1px solid #2d3442}
.bar input{flex:1;min-width:160px;background:#11141a;color:#e6eaf2;border:1px solid #303746;border-radius:4px;padding:4px 8px}
.bar button{background:#2a3140;color:#e6eaf2;border:1px solid #3d4659;border-radius:4px;padding:4px 10px;cursor:pointer}
.ok{background:#1f4d3a!important;border-color:#2c7a59!important}.no{background:#5a2328!important;border-color:#8b333b!important}
.st{font-size:12px;color:#93a0b5;margin-left:8px}</style></head><body>
<div class="bar"><strong>${t}</strong><input id="d" placeholder="Reason or note for block / comment"/>
<button class="ok" onclick="s('accept_all')">Accept All</button><button class="no" onclick="s('block')">Block</button>
<button onclick="s('comment')">Comment</button><button onclick="s('pause',1)">Pause/Resume</button><span class="st" id="st"></span></div>${body}
<script>const tok=${JSON.stringify(token)},repoRoot=${JSON.stringify(repoPath)};
async function s(v,g){const d=document.getElementById('d').value;
const r=await fetch('/verdict?token='+encodeURIComponent(tok),{method:'POST',headers:{'content-type':'application/json'},
body:JSON.stringify({verdict:v,repoRoot,reason:v==='block'?d:undefined,note:v==='comment'?d:undefined,toggleHold:Boolean(g)})});
const j=await r.json();document.getElementById('st').textContent=j.ok?'sent: '+(j.outcome?.verdict||v):'err: '+(j.error||'failed');}</script></body></html>`;
}

async function defaultOpenBrowser(url: string): Promise<boolean> {
	const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
	try {
		spawnProcess(cmd, process.platform === "win32" ? ["/c", "start", "", url] : [url], {
			detached: true,
			stdio: "ignore",
			windowsHide: true,
		}).unref();
		return true;
	} catch {
		return false;
	}
}

export class ManagedWindowManager {
	private readonly sessionCoworkDir: string;
	private readonly bridge: CoworkBridge;
	private readonly getSettings: () => CoworkSettings;
	private readonly piExecutable: string;
	private readonly piArgsPrefix: readonly string[];
	private readonly run: BoundedCommandRunner;
	private readonly detectHerdr: typeof detectHerdrCallerContext;
	private readonly connectHerdr: typeof connectHerdrChannel;
	private readonly env: NodeJS.ProcessEnv;
	private readonly openBrowser: (url: string) => Promise<boolean>;
	private readonly onWindowClosed?: (handle: ManagedWindowHandle) => void;
	private readonly entries = new Map<string, ManagedEntry>();
	private readonly keyToId = new Map<string, string>();
	private nextSeq = 1;

	constructor(options: ManagedWindowManagerOptions) {
		const safeSession = options.sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "session";
		this.sessionCoworkDir = join(options.agentDir ?? join(homedir(), ".pi", "agent"), "run", `cowork-${safeSession}`);
		this.bridge = options.bridge;
		this.getSettings = options.getSettings ?? (() => ({ autoMode: "manual" }));
		this.piExecutable = options.piExecutable ?? "pi";
		this.piArgsPrefix = options.piArgsPrefix ?? [];
		this.run = options.run ?? runBoundedCommand;
		this.detectHerdr = options.detectHerdr ?? detectHerdrCallerContext;
		this.connectHerdr = options.connectHerdr ?? connectHerdrChannel;
		this.env = options.env ?? process.env;
		this.openBrowser = options.openBrowser ?? defaultOpenBrowser;
		this.onWindowClosed = options.onWindowClosed;
	}

	async open(spec: ManagedWindowSpec): Promise<ManagedWindowHandle> {
		const repoPath = resolve(spec.repoOrWorktreePath);
		const key = windowKey(spec.kind, repoPath);
		const existingId = this.keyToId.get(key);
		const existing = existingId ? this.entries.get(existingId) : undefined;
		if (existing) {
			existing.handle = { ...existing.handle, lastFocusedAt: Date.now() };
			await this.focusHandle(existing);
			return existing.handle;
		}
		if (existingId) this.keyToId.delete(key);

		const id = `cw-${this.nextSeq++}`;
		const title = spec.title ?? (spec.kind === "preview" ? "Pi Preview" : "Pi Diff Cowork");
		const settings = this.getSettings();
		const preferred = spec.preferredBackend ?? settings.preferredBackend;
		const entry =
			spec.kind === "preview" || preferred === "browser"
				? await this.openBrowserWindow(id, key, spec, repoPath, title)
				: await this.openDiffWindow(
						id,
						key,
						repoPath,
						title,
						spec.layout ?? settings.layout ?? "split",
						clampRatio(spec.splitRatio ?? settings.splitRatio),
						preferred,
						settings,
					);
		this.entries.set(id, entry);
		this.keyToId.set(key, id);
		return entry.handle;
	}

	private async openDiffWindow(
		id: string,
		key: string,
		repoPath: string,
		title: string,
		layout: "split" | "tab",
		ratio: number,
		preferred: ManagedWindowBackendKind | undefined,
		settings: CoworkSettings,
	): Promise<ManagedEntry> {
		const overlayPath = await writeLazygitOverlay({
			sessionCoworkDir: this.sessionCoworkDir,
			repoPath,
			piExecutable: this.piExecutable,
			piArgsPrefix: this.piArgsPrefix,
			refreshIntervalSeconds: settings.refreshIntervalSeconds,
		});
		const lgCmd = ["lazygit", ...buildLazygitArgs({ repoPath, overlayPath })].map(shSingleQuote).join(" ");
		const winEnv = this.bridge.envForWindow(id);
		const order: ManagedWindowBackendKind[] = preferred
			? [...new Set<ManagedWindowBackendKind>([preferred, "herdr", "tmux", "overlay"])]
			: ["herdr", "tmux", "overlay"];
		for (const backend of order) {
			if (backend === "herdr") {
				const entry = await this.tryOpenHerdr(id, key, repoPath, title, overlayPath, lgCmd, winEnv, layout, ratio);
				if (entry) return entry;
			} else if (backend === "tmux") {
				const entry = await this.tryOpenTmux(id, key, repoPath, title, overlayPath, lgCmd, winEnv, layout, ratio);
				if (entry) return entry;
			} else if (backend === "overlay") {
				break;
			}
		}
		return {
			key,
			handle: {
				id,
				kind: "diff",
				backend: "overlay",
				repoOrWorktreePath: repoPath,
				title,
				overlayPath,
				owned: true,
				openedAt: Date.now(),
			},
		};
	}

	private async tryOpenHerdr(
		id: string,
		key: string,
		repoPath: string,
		title: string,
		overlayPath: string,
		lgCmd: string,
		winEnv: Record<string, string>,
		layout: "split" | "tab",
		ratio: number,
	): Promise<ManagedEntry | undefined> {
		if (this.env.HERDR_ENV !== "1") return undefined;
		const detected = await this.detectHerdr(this.env, this.connectHerdr);
		if (detected.status !== "owned") return undefined;
		const caller = detected.caller;
		const exe = caller.binPath ?? "herdr";
		const runEnv = { ...this.env, HERDR_SOCKET_PATH: caller.socketPath };
		const baseArgs =
			layout === "tab"
				? [
						"tab",
						"create",
						"--workspace",
						caller.workspaceId,
						"--cwd",
						repoPath,
						"--no-focus",
						...envArgs(winEnv, "--env"),
					]
				: [
						"pane",
						"split",
						caller.paneId,
						"--direction",
						"right",
						"--ratio",
						String(ratio),
						"--cwd",
						repoPath,
						"--no-focus",
						...envArgs(winEnv, "--env"),
					];

		let out = await this.run(exe, baseArgs, { env: runEnv, timeoutMs: 10000 });
		if ((out.reason !== "exited" || out.code !== 0) && layout === "split") {
			out = await this.run(
				exe,
				baseArgs.filter((arg, idx) => arg !== "--ratio" && baseArgs[idx - 1] !== "--ratio"),
				{ env: runEnv, timeoutMs: 10000 },
			);
		}
		if (out.reason !== "exited" || out.code !== 0) return undefined;

		let parsedPane: ReturnType<typeof parseHerdrPane>;
		try {
			const result = herdrRecord(herdrRecord(JSON.parse(out.stdout)).result);
			parsedPane = parseHerdrPane(result.pane ?? result.root_pane);
		} catch {
			return undefined;
		}

		let channel: HerdrEventChannel | undefined;
		let unsubscribe: (() => void) | undefined;
		try {
			channel = await this.connectHerdr(caller.socketPath, AbortSignal.timeout(5000));
			const off = channel.onEvent((raw) => {
				const ev = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
				const data = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : {};
				if (data.pane_id === parsedPane.paneId && (ev.event === "pane_closed" || ev.event === "pane_exited")) {
					this.deregister(id);
				}
			});
			unsubscribe = () => {
				off();
				channel?.close();
			};
			await subscribeHerdrPaneEvents(channel, parsedPane.paneId);
			await channel.request("pane.send_input", { pane_id: parsedPane.paneId, text: lgCmd, keys: ["enter"] });
		} catch {
			unsubscribe?.();
			return undefined;
		}
		return {
			key,
			herdrCaller: caller,
			unsubscribe,
			handle: {
				id,
				kind: "diff",
				backend: "herdr",
				repoOrWorktreePath: repoPath,
				title,
				paneId: parsedPane.paneId,
				terminalId: parsedPane.terminalId,
				workspaceId: parsedPane.workspaceId,
				tabId: parsedPane.tabId,
				overlayPath,
				owned: true,
				openedAt: Date.now(),
			},
		};
	}

	private async tryOpenTmux(
		id: string,
		key: string,
		repoPath: string,
		title: string,
		overlayPath: string,
		lgCmd: string,
		winEnv: Record<string, string>,
		layout: "split" | "tab",
		ratio: number,
	): Promise<ManagedEntry | undefined> {
		if (!this.env.TMUX?.trim()) return undefined;
		const pct = Math.max(20, Math.min(80, Math.round(ratio * 100)));
		const args =
			layout === "tab"
				? ["new-window", "-d", "-P", "-F", "#{pane_id}", "-c", repoPath, ...envArgs(winEnv, "-e"), lgCmd]
				: [
						"split-window",
						"-h",
						"-d",
						"-P",
						"-F",
						"#{pane_id}",
						"-p",
						String(pct),
						"-c",
						repoPath,
						...envArgs(winEnv, "-e"),
						lgCmd,
					];
		const out = await this.run("tmux", args, { env: this.env, timeoutMs: 10000 });
		const target = out.stdout.trim();
		if (out.reason !== "exited" || out.code !== 0 || !target) return undefined;
		return {
			key,
			handle: {
				id,
				kind: "diff",
				backend: "tmux",
				repoOrWorktreePath: repoPath,
				title,
				tmuxTarget: target,
				overlayPath,
				owned: true,
				openedAt: Date.now(),
			},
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
			void this.handlePreviewRequest(req, res, previewToken, title, repoPath, rawPath, id);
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
		void this.openBrowser(url);
		return {
			key,
			previewServer: server,
			handle: {
				id,
				kind: spec.kind,
				backend: "browser",
				repoOrWorktreePath: repoPath,
				title,
				url,
				owned: true,
				openedAt: Date.now(),
			},
		};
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
		if (!tokenEquals(expectedToken, headerToken || parsed.searchParams.get("token") || "")) {
			res.writeHead(403, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: false, error: "Unauthorized preview token." }));
			return;
		}
		if (parsed.pathname === "/raw" && rawPath) {
			try {
				const content = readFileSync(rawPath, "utf8");
				res.writeHead(200, {
					"content-type": /\.html?$/i.test(rawPath) ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
				});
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
				if (bytes > MAX_COWORK_PAYLOAD_BYTES) {
					res.writeHead(413, { "content-type": "application/json" });
					res.end(JSON.stringify({ ok: false, error: "Payload too large." }));
					return;
				}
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
						socketPath: this.bridge.socketPath,
						token: this.bridge.token,
					},
					this.env,
				);
				res.writeHead(reply.ok ? 200 : 400, { "content-type": "application/json" });
				res.end(JSON.stringify(reply));
			} catch {
				res.writeHead(400, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: false, error: "Invalid verdict JSON." }));
			}
			return;
		}
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(buildPreviewHtml(title, repoPath, expectedToken, Boolean(rawPath)));
	}

	private async focusHandle(entry: ManagedEntry): Promise<boolean> {
		if (entry.handle.backend === "herdr" && entry.herdrCaller && entry.handle.paneId) {
			const out = await this.run(entry.herdrCaller.binPath ?? "herdr", ["pane", "focus", entry.handle.paneId], {
				env: { ...this.env, HERDR_SOCKET_PATH: entry.herdrCaller.socketPath },
				timeoutMs: 5000,
			});
			return out.reason === "exited" && out.code === 0;
		}
		if (entry.handle.backend === "tmux" && entry.handle.tmuxTarget) {
			const out = await this.run("tmux", ["select-pane", "-t", entry.handle.tmuxTarget], {
				env: this.env,
				timeoutMs: 5000,
			});
			return out.reason === "exited" && out.code === 0;
		}
		return Boolean(entry.handle.url || entry.handle.backend === "overlay");
	}

	async focus(kind: ManagedWindowKind, repoOrWorktreePath: string): Promise<boolean> {
		const id = this.keyToId.get(windowKey(kind, repoOrWorktreePath));
		const entry = id ? this.entries.get(id) : undefined;
		if (!entry) return false;
		const ok = await this.focusHandle(entry);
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
		this.onWindowClosed?.(entry.handle);
		return entry;
	}

	async close(windowId: string): Promise<boolean> {
		const entry = this.deregister(windowId);
		if (!entry) return false;
		if (entry.previewServer) {
			const server = entry.previewServer;
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		}
		if (!entry.handle.owned) return false;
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
		const info = await this.run(exe, ["pane", "get", handle.paneId], { env: runEnv, timeoutMs: 5000 });
		if (info.reason !== "exited" || info.code !== 0) return;
		try {
			const pane = parseHerdrPane(herdrRecord(herdrRecord(JSON.parse(info.stdout)).result).pane);
			if (!samePaneOccupant(pane, { paneId: handle.paneId, terminalId: handle.terminalId })) return;
		} catch {
			return;
		}
		await this.run(exe, ["pane", "close", handle.paneId], { env: runEnv, timeoutMs: 5000 });
	}

	async closeAll(): Promise<void> {
		for (const id of [...this.entries.keys()]) await this.close(id);
		try {
			rmSync(this.sessionCoworkDir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup of session overlay files.
		}
	}
}
