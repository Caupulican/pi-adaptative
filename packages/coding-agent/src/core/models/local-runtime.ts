import type { ChildProcess } from "node:child_process";
import {
	copyFileSync,
	createReadStream,
	type Dirent,
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { homedir, arch as osArch, platform as osPlatform } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as nodeZlib from "node:zlib";
import { StreamingLineDecoder } from "@caupulican/pi-ai/streaming-lines";
import { isProcessAlive } from "../../kernel/reliability/process-tree.ts";
import { fnv1aHash32 } from "../../kernel/transient-record-decision.ts";
import {
	type ChildProcessTerminationResult,
	spawnProcess,
	waitForChildProcessWithTermination,
} from "../../utils/child-process.ts";
import { interfaceText } from "../language/interface-text.ts";
import { redactKnownSecrets } from "../security/secret-text.ts";
import { modelsDir as agentModelsDir, runtimesDir as agentRuntimesDir } from "../storage/agent-paths.ts";
import { getBundledResourcesDir } from "../storage/runtime-config.ts";
import {
	deriveHostLocalInferenceProfile,
	type LocalInferenceProfile,
	type LocalInferenceProfileMode,
	ollamaEnvironmentForLocalInferenceProfile,
} from "./local-inference-profile.ts";
import { importOllamaBlob, verifyOllamaBlobFile } from "./ollama-blob-import.ts";
import { waitForOllamaListener } from "./ollama-readiness.ts";
import { SerializedOperationCoordinator } from "./runtime-operation-coordinator.ts";
import {
	createRuntimeCommandRunner,
	extractZipArchive,
	installRuntimeArchive,
	type ManagedRuntimeChild,
	type ManagedRuntimeSpawn,
	type RuntimeCommandResult,
	type RuntimeCommandRunner,
	requireRuntimeStdin,
	resolveRuntimeLifecycleDependencies,
	runtimeCommandAvailable,
	runtimeCommandErrorTail,
	tryFileSizeBytes,
	venvExecutable,
} from "./runtime-process.ts";

export type { RuntimeCommandResult, RuntimeCommandRunner } from "./runtime-process.ts";

const MAX_OLLAMA_PULL_LINE_CHARS = 64 * 1024 * 1024;

/**
 * Local model runtime manager (local-model-lifecycle-design.md): Ollama first, interface kept
 * runtime-agnostic. Pi SPAWNS the serve process itself with OWNED model storage
 * (`OLLAMA_MODELS=<agentDir>/models/ollama`) so every downloaded weight lives inside pi's tree —
 * per-model disk accounting is trivial and full cleanup is one directory. User-level Ollama stores
 * can be imported into the owned store, but are never silently served or deleted.
 *
 * Hard boundaries (design "Hard boundaries"): lifecycle actions are USER commands only — this
 * module is never exposed as a model-invokable tool; install is GUIDE MODE (exact manual steps,
 * never `curl | sh`); removal is explicit, disclosed, and never automatic.
 */

export type OllamaStoreKind = "pi-owned" | "user" | "external";

export interface OllamaStoreSummary {
	kind: OllamaStoreKind;
	path: string;
	modelCount: number;
}

export interface LocalRuntimeStatus {
	binaryPath?: string;
	binarySource?: "system" | "user" | "pi-owned";
	serverUp: boolean;
	serverUrl: string;
	/** True when the responding server is a child process pi spawned (owned storage applies). */
	managedByPi: boolean;
	/** Owned weights directory. This is pi's canonical Ollama store. */
	ownedModelsDir: string;
	userModelsDir: string;
	ownedStore: OllamaStoreSummary;
	userStore: OllamaStoreSummary;
	activeStore?: OllamaStoreSummary;
	/** Models reported by the configured live server; empty when it is down. */
	serverModels: InstalledLocalModel[];
	serverModelsError?: string;
}

export interface InstalledLocalModel {
	name: string;
	sizeBytes: number;
	digest?: string;
}

function requestTimeout(signal?: AbortSignal, ms = 10_000): AbortSignal {
	const timeout = AbortSignal.timeout(ms);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function modelRequestFailure(error: unknown) {
	return { ok: false as const, error: redactKnownSecrets(error instanceof Error ? error.message : String(error)) };
}

async function parseOllamaTags(response: Response): Promise<InstalledLocalModel[]> {
	const { models } = (await response.json()) as { models?: unknown };
	if (models == null) return [];
	if (!Array.isArray(models)) throw new Error("Invalid Ollama model list");
	return models
		.filter((model) => typeof model?.name === "string")
		.map((model) => ({
			name: model.name,
			sizeBytes: typeof model.size === "number" ? model.size : 0,
			...(typeof model.digest === "string" ? { digest: model.digest } : {}),
		}));
}

interface OllamaPsModel {
	name?: string;
	model?: string;
	size?: number;
	size_vram?: number;
}

export interface OllamaImportResult {
	sourceDir: string;
	targetDir: string;
	manifestsImported: number;
	manifestsSkipped: number;
	blobsHardlinked: number;
	blobsCopied: number;
	blobsSkipped: number;
	bytesImported: number;
}

export interface OllamaModelInfo {
	modelInfo: Record<string, unknown>;
	capabilities: string[];
}

export type OllamaModelParameter = string | number | boolean;

/** Current structured `/api/create` contract. Keep raw Modelfile syntax out of callers so managed
 * profiles and context sizing cannot drift from the runtime adapter's supported request shape. */
export interface OllamaCreateModelInput {
	name: string;
	from: string;
	template?: string;
	renderer?: string;
	parser?: string;
	parameters?: Readonly<Record<string, OllamaModelParameter>>;
}

/** Pinned ollama release for the managed installer below. Bump here when needed — one constant. */
export const OLLAMA_PINNED_VERSION = "0.40.13";

export type OllamaAssetKind = "tar-zst" | "tar-gz" | "zip";

export interface OllamaReleaseAsset {
	name: string;
	kind: OllamaAssetKind;
}

/**
 * Maps a platform/arch pair (node's `os.platform()`/`os.arch()`) to the exact ollama release asset
 * name for {@link OLLAMA_PINNED_VERSION} — verified against the real ollama/ollama GitHub release
 * and its own install.sh, not guessed: darwin ships a CLI `.tgz` (the `.app`/`.dmg`/`Ollama-*.zip`
 * assets are the separate GUI-app installer, not what we want), linux ships `.tar.zst` per arch,
 * windows ships `.zip` per arch. Pure and exported so it's independently testable and reusable
 * (e.g. by a future doctor-driven managed install) without touching OllamaRuntime.
 */
export function resolveOllamaAsset(plat: string, architecture: string): OllamaReleaseAsset | undefined {
	if (plat === "darwin") {
		// Universal binary — one asset for both arm64 and x64.
		return { name: "ollama-darwin.tgz", kind: "tar-gz" };
	}
	if (plat === "linux") {
		const archName = architecture === "arm64" ? "arm64" : "amd64";
		return { name: `ollama-linux-${archName}.tar.zst`, kind: "tar-zst" };
	}
	if (plat === "win32") {
		const archName = architecture === "arm64" ? "arm64" : "amd64";
		return { name: `ollama-windows-${archName}.zip`, kind: "zip" };
	}
	return undefined;
}

export interface LocalRuntimeDeps {
	fetchFn?: typeof fetch;
	spawnFn?: ManagedRuntimeSpawn;
	existsFn?: (path: string) => boolean;
	linkFile?: (source: string, target: string) => void;
	copyFile?: (source: string, target: string) => void;
	envPath?: string;
	homeDir?: string;
	sleepFn?: (ms: number) => Promise<void>;
	/** os.platform()/os.arch() equivalents — injectable so asset/runtime resolution is testable per platform. */
	platform?: () => string;
	arch?: () => string;
	/** Host capacity probes used once to derive the bounded local inference profile. */
	totalMemoryBytes?: () => number;
	logicalCpuCount?: () => number;
	/** Runs a runtime-management command (Python venv/pip/download probe). Injectable so tests never
	 * install packages or hit the network. */
	runCommand?: RuntimeCommandRunner;
	/** Override for bundled runtime helper scripts, used by tests and source/binary packaging checks. */
	transformersServerScriptPath?: string;
	/** Node's built-in zstd decompress transform, when THIS runtime's node:zlib has it — undefined
	 * forces the system-zstd fallback. Injectable so tests can force either path deterministically
	 * instead of depending on whatever Node happens to be running the test. */
	createZstdDecompress?: () => NodeJS.ReadWriteStream;
	/** Whether a named command exists on PATH (e.g. system `zstd`), for the extraction fallback. */
	hasCommand?: (command: string) => boolean;
	/** Runs the extraction step for a downloaded archive. Injectable so installManaged's
	 * download->extract->verify orchestration is testable without a real tar/zstd/unzip pipeline;
	 * defaults to the real spawn-based extractor. */
	extractArchive?: (
		input: NodeJS.ReadableStream,
		destDir: string,
		kind: OllamaAssetKind,
	) => Promise<{ ok: boolean; error?: string }>;
}

const DEFAULT_BASE_URL = "http://127.0.0.1:11434";
const HEALTH_TIMEOUT_MS = 2_000;
const LOCAL_RUNTIME_COMMAND_TIMEOUT_MS = 15 * 60_000;
const LOCAL_RUNTIME_EXTRACTION_TIMEOUT_MS = 10 * 60_000;
const LOCAL_RUNTIME_KILL_GRACE_MS = 2_000;
const START_POLL_ATTEMPTS = 20;
const START_POLL_INTERVAL_MS = 500;
const TRANSFORMERS_PORT_BASE = 18_100;
const TRANSFORMERS_PORT_SPAN = 1_000;
const TRANSFORMERS_START_POLL_ATTEMPTS = 240;
const TRANSFORMERS_RUNTIME_DIR_NAME = "hf-transformers";
const TRANSFORMERS_VENV_DIR_NAME = "venv";
const TRANSFORMERS_SERVER_RELATIVE_PATH = join("runtimes", "hf-transformers-openai-server.py");
const TRANSFORMERS_PINNED_PACKAGES = ["transformers==5.16.1", "huggingface-hub==1.30.0", "safetensors==0.8.0"];
const TRANSFORMERS_REQUIRED_MODULES = ["torch", "transformers", "huggingface_hub", "safetensors"];
const TORCH_PINNED_VERSION = "2.14.0";

/** Registration uses the OpenAI-compatible /v1 endpoint; lifecycle calls use the server root. */
export function localRuntimeServerUrl(baseUrl: string): string {
	return baseUrl.replace(/\/(?:v1\/?)?$/, "");
}

export function normalizeOllamaBaseUrl(baseUrl = DEFAULT_BASE_URL): string {
	const normalized = localRuntimeServerUrl(baseUrl);
	try {
		const url = new URL(normalized);
		if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname.toLowerCase() !== "localhost")
			return normalized;
		url.hostname = "127.0.0.1";
		return url.toString().replace(/\/$/, "");
	} catch {
		return normalized;
	}
}

interface RuntimeStartResult {
	started: boolean;
	reason: string;
}

function cancelledRuntimeStart(): RuntimeStartResult {
	return { started: false, reason: "start_cancelled" };
}

async function awaitRuntimeStart(args: {
	attempts: number;
	serverUp: () => Promise<boolean>;
	sleep: (ms: number) => Promise<void>;
	isCurrent: () => boolean;
	onTimeout: () => void;
}): Promise<RuntimeStartResult> {
	for (let attempt = 0; attempt < args.attempts; attempt++) {
		const up = await args.serverUp();
		if (!args.isCurrent()) return cancelledRuntimeStart();
		if (up) return { started: true, reason: "started" };
		await args.sleep(START_POLL_INTERVAL_MS);
		if (!args.isCurrent()) return cancelledRuntimeStart();
	}
	args.onTimeout();
	return { started: false, reason: "health_check_timeout" };
}

function terminateManagedRuntimeProcess(child: ChildProcess): void {
	void waitForChildProcessWithTermination(child, {
		signal: AbortSignal.abort(),
		killGraceMs: LOCAL_RUNTIME_KILL_GRACE_MS,
	}).catch(() => {
		child.kill("SIGKILL");
		child.unref();
	});
}

function isHardlinkFallbackError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const code = (error as { code?: unknown }).code;
	return code === "EXDEV" || code === "EACCES" || code === "EPERM";
}

const runCommandDefault = createRuntimeCommandRunner({
	timeoutMs: LOCAL_RUNTIME_COMMAND_TIMEOUT_MS,
	killGraceMs: LOCAL_RUNTIME_KILL_GRACE_MS,
});

export function resolveTransformersBaseUrl(modelId: string, baseUrl?: string): string {
	if (baseUrl !== undefined) return localRuntimeServerUrl(baseUrl);
	const port = TRANSFORMERS_PORT_BASE + (fnv1aHash32(modelId) % TRANSFORMERS_PORT_SPAN);
	return `http://127.0.0.1:${port}`;
}

export class OllamaRuntime {
	private readonly _agentDir: string;
	private readonly _baseUrl: string;
	private readonly _fetch: typeof fetch;
	private readonly _spawn: NonNullable<LocalRuntimeDeps["spawnFn"]>;
	private readonly _exists: (path: string) => boolean;
	private readonly _linkFile: (source: string, target: string) => void;
	private readonly _copyFile: (source: string, target: string) => void;
	private readonly _envPath: string;
	private readonly _homeDir: string;
	private readonly _sleep: (ms: number) => Promise<void>;
	private readonly _platform: () => string;
	private readonly _arch: () => string;
	private readonly _createZstdDecompress: (() => NodeJS.ReadWriteStream) | undefined;
	private readonly _hasCommand: (command: string) => boolean;
	private readonly _extractArchiveFn: NonNullable<LocalRuntimeDeps["extractArchive"]>;
	private readonly _profile: LocalInferenceProfile;
	private readonly _starts = new SerializedOperationCoordinator<RuntimeStartResult>();
	private _child: ManagedRuntimeChild | undefined;
	private _childModelsDir: string | undefined;
	private _ownsListener = false;

	constructor(args: {
		agentDir: string;
		baseUrl?: string;
		profileMode?: LocalInferenceProfileMode;
		deps?: LocalRuntimeDeps;
	}) {
		this._agentDir = args.agentDir;
		this._baseUrl = normalizeOllamaBaseUrl(args.baseUrl);
		[this._fetch, this._spawn, this._exists, this._sleep] = resolveRuntimeLifecycleDependencies(args.deps);
		this._linkFile = args.deps?.linkFile ?? linkSync;
		this._copyFile = args.deps?.copyFile ?? copyFileSync;
		this._envPath = args.deps?.envPath ?? process.env.PATH ?? "";
		this._homeDir = args.deps?.homeDir ?? homedir();
		this._platform = args.deps?.platform ?? osPlatform;
		this._arch = args.deps?.arch ?? osArch;
		this._profile = deriveHostLocalInferenceProfile(args.profileMode ?? "balanced", args.deps);
		// Feature-detect (not version-sniff): recent Node added zstd natively to node:zlib. Verified
		// present on this repo's minimum supported Node (>=22.19.0); still detected at runtime rather
		// than assumed, so an older/different Node correctly falls through to the system-zstd path.
		// `"createZstdDecompress" in deps` (rather than `??`) so a test can force the fallback path by
		// passing the key as explicitly undefined, distinct from omitting it (real auto-detection).
		this._createZstdDecompress =
			args.deps && "createZstdDecompress" in args.deps
				? args.deps.createZstdDecompress
				: typeof nodeZlib.createZstdDecompress === "function"
					? () => nodeZlib.createZstdDecompress()
					: undefined;
		this._hasCommand = args.deps?.hasCommand ?? runtimeCommandAvailable;
		this._extractArchiveFn =
			args.deps?.extractArchive ?? ((input, destDir, kind) => this._extractArchive(input, destDir, kind));
	}

	get lifetime(): AbortSignal {
		return this._starts.signal;
	}

	get baseUrl(): string {
		return this._baseUrl;
	}

	ownedModelsDir(): string {
		return agentModelsDir("ollama", this._agentDir);
	}

	async importVerifiedBlob(args: { file: string; sha256: string; size: number; signal: AbortSignal }): Promise<void> {
		const assertOwned = () => {
			args.signal.throwIfAborted();
			if (!this._hasOwnedListener() || this._childModelsDir !== this.ownedModelsDir())
				throw new Error("Blob import requires this runtime's owned Ollama listener and Pi-owned store");
		};
		assertOwned();
		await importOllamaBlob({
			...args,
			port: {
				upload: async (path, digest, signal) => {
					assertOwned();
					const stream = createReadStream(path);
					try {
						const response = await this._fetch(`${this._baseUrl}/api/blobs/sha256:${digest}`, {
							method: "POST",
							body: stream as unknown as BodyInit,
							duplex: "half",
							redirect: "error",
							signal,
						} as RequestInit & { duplex: "half" });
						if (!response.ok) throw new Error(`Ollama blob upload failed with HTTP ${response.status}`);
						await response.body?.cancel();
					} finally {
						stream.destroy();
					}
					assertOwned();
				},
				verifyCache: async (digest, size, signal) => {
					assertOwned();
					await verifyOllamaBlobFile(
						join(this.ownedModelsDir(), "blobs", `sha256-${digest}`),
						size,
						digest,
						signal,
					);
					assertOwned();
				},
			},
		});
	}

	userModelsDir(): string {
		return join(this._homeDir, ".ollama", "models");
	}

	private _storeSummary(kind: OllamaStoreKind, path: string): OllamaStoreSummary {
		return { kind, path, modelCount: this._walkFiles(join(path, "manifests")).length };
	}

	private _walkFiles(root: string): string[] {
		if (!this._exists(root)) return [];
		let entries: Dirent[];
		try {
			entries = readdirSync(root, { withFileTypes: true });
		} catch {
			return [];
		}
		const files: string[] = [];
		for (const entry of entries) {
			const path = join(root, entry.name);
			if (entry.isDirectory()) files.push(...this._walkFiles(path));
			else if (entry.isFile()) files.push(path);
		}
		return files;
	}

	private _findBinary(): { path: string; source: "system" | "user" | "pi-owned" } | undefined {
		const binaryName = this._platform() === "win32" ? "ollama.exe" : "ollama";
		const piOwned = join(agentRuntimesDir("ollama", this._agentDir), "bin", binaryName);
		if (this._exists(piOwned)) return { path: piOwned, source: "pi-owned" };
		const userLevel = join(this._homeDir, ".local", "share", "ollama-dist", "bin", binaryName);
		if (this._exists(userLevel)) return { path: userLevel, source: "user" };
		for (const dir of this._envPath.split(delimiter)) {
			if (!dir) continue;
			const candidate = join(dir, binaryName);
			if (this._exists(candidate)) return { path: candidate, source: "system" };
		}
		return undefined;
	}

	private async _serverUp(): Promise<boolean> {
		return (await this._serverModels()).up;
	}

	private async _serverModels(): Promise<{ up: boolean; models: InstalledLocalModel[]; error?: string }> {
		try {
			const response = await this._tags(AbortSignal.timeout(HEALTH_TIMEOUT_MS));
			// A malformed inventory still indicates a live listener. Do not spawn over it.
			try {
				return { up: true, models: await parseOllamaTags(response) };
			} catch (error) {
				return { up: true, models: [], error: String(error) };
			}
		} catch {
			return { up: false, models: [] };
		}
	}

	private _hasOwnedListener(): boolean {
		return (
			this._ownsListener &&
			this._child !== undefined &&
			this._child.exitCode === null &&
			this._child.signalCode === null
		);
	}

	private _activeStoreSummary(
		serverModelCount: number,
		ownedStore: OllamaStoreSummary,
		userStore: OllamaStoreSummary,
	): OllamaStoreSummary {
		if (this._hasOwnedListener() && this._childModelsDir) {
			return {
				kind: this._childModelsDir === ownedStore.path ? "pi-owned" : "user",
				path: this._childModelsDir,
				modelCount: serverModelCount,
			};
		}
		if (serverModelCount > 0 && ownedStore.modelCount !== userStore.modelCount) {
			if (serverModelCount === ownedStore.modelCount) return { ...ownedStore };
			if (serverModelCount === userStore.modelCount) return { ...userStore };
		}
		return { kind: "external", path: "external/unknown", modelCount: serverModelCount };
	}

	async detect(): Promise<LocalRuntimeStatus> {
		const binary = this._findBinary();
		const serverModels = await this._serverModels();
		const ownedStore = this._storeSummary("pi-owned", this.ownedModelsDir());
		const userStore = this._storeSummary("user", this.userModelsDir());
		const activeStore = serverModels.up
			? this._activeStoreSummary(serverModels.models.length, ownedStore, userStore)
			: undefined;
		return {
			binaryPath: binary?.path,
			binarySource: binary?.source,
			serverUp: serverModels.up,
			serverUrl: this._baseUrl,
			managedByPi: this._hasOwnedListener() && serverModels.up,
			ownedModelsDir: ownedStore.path,
			userModelsDir: userStore.path,
			ownedStore,
			userStore,
			activeStore,
			serverModels: serverModels.models,
			...(serverModels.error && { serverModelsError: serverModels.error }),
		};
	}

	importUserModels(): OllamaImportResult {
		const sourceDir = this.userModelsDir();
		const targetDir = this.ownedModelsDir();
		const result: OllamaImportResult = {
			sourceDir,
			targetDir,
			manifestsImported: 0,
			manifestsSkipped: 0,
			blobsHardlinked: 0,
			blobsCopied: 0,
			blobsSkipped: 0,
			bytesImported: 0,
		};
		if (sourceDir === targetDir || !this._exists(sourceDir)) return result;
		mkdirSync(targetDir, { recursive: true });
		for (const kind of ["manifests", "blobs"] as const) {
			const sourceRoot = join(sourceDir, kind);
			const targetRoot = join(targetDir, kind);
			for (const source of this._walkFiles(sourceRoot)) {
				const target = join(targetRoot, relative(sourceRoot, source));
				if (this._exists(target)) {
					if (kind === "manifests") result.manifestsSkipped++;
					else result.blobsSkipped++;
					continue;
				}
				mkdirSync(dirname(target), { recursive: true });
				if (kind === "manifests") {
					this._copyFile(source, target);
					result.manifestsImported++;
					continue;
				}
				try {
					this._linkFile(source, target);
					result.blobsHardlinked++;
				} catch (error) {
					if (!isHardlinkFallbackError(error)) throw error;
					this._copyFile(source, target);
					result.blobsCopied++;
				}
				result.bytesImported += tryFileSizeBytes(target) ?? 0;
			}
		}
		return result;
	}

	/**
	 * Manual-steps fallback text — shown when the managed install below wasn't offered (headless),
	 * was declined, or itself failed. #31 reversed the stance for ollama specifically: pi CAN install
	 * it for you now (consent-gated, a controlled download into pi's own runtimes dir, never
	 * `curl | sh`) — these steps are the alternative for when that path isn't taken.
	 */
	installGuide(): string[] {
		return interfaceText().localModels.models.installGuide.ollama(
			join(this._homeDir, ".local", "share", "ollama-dist"),
		);
	}

	/** Which decompressor to use for a `.tar.zst` asset — native (this Node's own zlib) is always
	 * preferred when available, even if a system `zstd` ALSO exists, since it needs no external
	 * dependency at all. Verified per-runtime by feature detection (see the constructor), not by
	 * guessing from a Node version number. */
	private _chooseZstdStrategy(): { kind: "native" } | { kind: "system" } | { kind: "unavailable" } {
		if (this._createZstdDecompress) return { kind: "native" };
		if (this._hasCommand("zstd")) return { kind: "system" };
		return { kind: "unavailable" };
	}

	/**
	 * Managed install (#31): a consent-gated, controlled download of the pinned ollama release into
	 * pi's OWN runtimes dir (`<agentDir>/runtimes/ollama/`) — never `curl | sh`, never a second
	 * server instance, and distinct from {@link start}'s owned MODEL storage (this is the binary
	 * itself). Callers (the router's consent flow, and later a doctor-driven install) own the
	 * consent/UI; this method only does the mechanical download+extract+verify and reports the
	 * outcome honestly. `onProgress` is best-effort UI feedback, not a completion signal.
	 */
	async installManaged(
		onProgress?: (status: string) => void,
		signal?: AbortSignal,
	): Promise<{ ok: boolean; error?: string }> {
		const asset = resolveOllamaAsset(this._platform(), this._arch());
		if (!asset) return { ok: false, error: "unsupported-platform" };

		const downloadUrl = `https://github.com/ollama/ollama/releases/download/v${OLLAMA_PINNED_VERSION}/${asset.name}`;
		const destDir = agentRuntimesDir("ollama", this._agentDir);
		const extracted = await installRuntimeArchive(
			this._fetch,
			downloadUrl,
			destDir,
			asset,
			this._extractArchiveFn,
			onProgress,
			signal,
		);
		if (!extracted.ok) return extracted;

		const binaryName = this._platform() === "win32" ? "ollama.exe" : "ollama";
		const binaryPath = join(destDir, "bin", binaryName);
		if (!this._exists(binaryPath)) {
			return { ok: false, error: "extract-fail: binary not found after extraction" };
		}
		onProgress?.(interfaceText().localModels.installProgress.ollamaInstalled);
		return { ok: true };
	}

	/** Real extraction: `tar-gz` lets `tar` itself gunzip; `tar-zst` decompresses first (native
	 * node:zlib preferred, system `zstd` as fallback, an honest error if neither exists — see
	 * {@link _chooseZstdStrategy}); `zip` needs a seekable file, so it's buffered to disk first. */
	private async _extractArchive(
		input: NodeJS.ReadableStream,
		destDir: string,
		kind: OllamaAssetKind,
	): Promise<{ ok: boolean; error?: string }> {
		try {
			if (kind === "zip") {
				return await extractZipArchive(input, destDir, "ollama-download");
			}
			return await this._extractTar(input, destDir, kind);
		} catch (error) {
			return { ok: false, error: `extract-fail: ${error instanceof Error ? error.message : String(error)}` };
		}
	}

	private async _extractTar(
		input: NodeJS.ReadableStream,
		destDir: string,
		kind: "tar-gz" | "tar-zst",
	): Promise<{ ok: boolean; error?: string }> {
		const tarArgs = ["-xf", "-", "-C", destDir];
		let nativeZstd: (NodeJS.ReadWriteStream & Readable) | undefined;
		let zstdProc: ChildProcess | undefined;
		if (kind === "tar-zst") {
			const strategy = this._chooseZstdStrategy();
			if (strategy.kind === "unavailable") {
				return {
					ok: false,
					error: "zstd-missing: this archive needs zstd to decompress and neither Node's built-in support nor a system `zstd` binary was found. Install zstd (e.g. `apt-get install zstd`, `dnf install zstd`, `pacman -S zstd`) and try again.",
				};
			}
			if (strategy.kind === "native") {
				nativeZstd = this._createZstdDecompress?.() as unknown as NodeJS.ReadWriteStream & Readable;
			} else {
				zstdProc = spawnProcess("zstd", ["-d"], {
					detached: process.platform !== "win32",
					stdio: ["pipe", "pipe", "ignore"],
				});
			}
		} else {
			// tar itself handles gzip via -z — no separate decompression step needed.
			tarArgs[0] = "-xzf";
		}
		const tarProc = spawnProcess("tar", tarArgs, {
			detached: process.platform !== "win32",
			stdio: ["pipe", "ignore", "ignore"],
		});
		const terminationController = new AbortController();
		const processWaits = [tarProc, ...(zstdProc ? [zstdProc] : [])].map((proc) =>
			waitForChildProcessWithTermination(proc, {
				signal: terminationController.signal,
				timeoutMs: LOCAL_RUNTIME_EXTRACTION_TIMEOUT_MS,
				killGraceMs: LOCAL_RUNTIME_KILL_GRACE_MS,
			}),
		);
		const streamPipelines = nativeZstd
			? [pipeline(input as unknown as Readable, nativeZstd, requireRuntimeStdin(tarProc, "tar"))]
			: zstdProc
				? [
						pipeline(input as unknown as Readable, requireRuntimeStdin(zstdProc, "zstd")),
						pipeline(zstdProc.stdout as unknown as Readable, requireRuntimeStdin(tarProc, "tar")),
					]
				: [pipeline(input as unknown as Readable, requireRuntimeStdin(tarProc, "tar"))];
		let terminals: ChildProcessTerminationResult[];
		try {
			[, terminals] = await Promise.all([Promise.all(streamPipelines), Promise.all(processWaits)]);
		} catch (error) {
			terminationController.abort();
			await Promise.allSettled(processWaits);
			throw error;
		}
		const failedProcess = terminals.find((terminal) => terminal.reason === "timeout" || terminal.code !== 0);
		if (failedProcess) {
			return {
				ok: false,
				error:
					failedProcess.reason === "timeout"
						? `extract-fail: archive extraction timed out after ${LOCAL_RUNTIME_EXTRACTION_TIMEOUT_MS}ms`
						: `extract-fail: archive extraction exited with code ${failedProcess.code ?? "unknown"}`,
			};
		}
		return { ok: true };
	}

	private _startServer(modelsDir: string, retainForOperation = false): Promise<RuntimeStartResult> {
		return this._starts.run(JSON.stringify({ modelsDir, retainForOperation }), (isCurrent) =>
			this._startServerOnce(modelsDir, isCurrent, retainForOperation),
		);
	}

	private async _startServerOnce(
		modelsDir: string,
		isCurrent: () => boolean,
		retainForOperation: boolean,
	): Promise<RuntimeStartResult> {
		if (!isCurrent()) return cancelledRuntimeStart();
		const serverUp = await this._serverUp();
		if (!isCurrent()) return cancelledRuntimeStart();
		if (serverUp) {
			return {
				started: false,
				reason: this._hasOwnedListener() ? "already_running_managed" : "already_running_system",
			};
		}
		const binary = this._findBinary();
		if (!binary) return { started: false, reason: "binary_missing" };
		mkdirSync(modelsDir, { recursive: true });
		const env: NodeJS.ProcessEnv = {
			...process.env,
			OLLAMA_HOST: this._baseUrl.replace(/^https?:\/\//, ""),
			...ollamaEnvironmentForLocalInferenceProfile(this._profile),
			OLLAMA_MODELS: modelsDir,
		};
		if (!isCurrent()) return cancelledRuntimeStart();
		this._ownsListener = false;
		this._childModelsDir = modelsDir;
		this._child = this._spawn(binary.path, ["serve"], {
			detached: process.platform !== "win32",
			env,
			stdio: "pipe",
		});
		const child = this._child;
		child.on("exit", () => {
			if (this._child === child) this._ownsListener = false;
		});
		if (!retainForOperation) child.unref();
		try {
			await waitForOllamaListener(child, this._baseUrl, START_POLL_ATTEMPTS * START_POLL_INTERVAL_MS);
		} catch (error) {
			await this.stopAndWait();
			return { started: false, reason: error instanceof Error ? error.message : String(error) };
		}
		const stillOwned = () =>
			isCurrent() && this._child === child && child.exitCode === null && child.signalCode === null;
		if (!stillOwned()) return cancelledRuntimeStart();
		const result = await awaitRuntimeStart({
			attempts: START_POLL_ATTEMPTS,
			serverUp: () => this._serverUp(),
			sleep: this._sleep,
			isCurrent: stillOwned,
			onTimeout: () => {},
		});
		if (result.started && stillOwned()) {
			this._ownsListener = true;
			return result;
		}
		if (this._child === child) await this.stopAndWait();
		return result.started ? cancelledRuntimeStart() : result;
	}

	/**
	 * Start a pi-managed serve with OWNED storage and the hardened env verified on this class of
	 * hardware. No-op (reported) when a server already responds — pi never double-serves. Used by
	 * `/models add` et al, where isolated per-model-pull storage is the point.
	 */
	start(options?: { retainForOperation?: boolean }): Promise<RuntimeStartResult> {
		return this._startServer(this.ownedModelsDir(), options?.retainForOperation ?? false);
	}

	/** Admit a standalone operation only with an idle listener and the Pi-managed binary. Cleanup stays with its caller. */
	async startExclusiveOwned(signal: AbortSignal, errors: { running: string; binary: string }): Promise<void> {
		const status = await this.detect();
		signal.throwIfAborted();
		if (status.serverUp) throw new Error(errors.running);
		if (status.binarySource !== "pi-owned") throw new Error(errors.binary);
		const started = await this.start({ retainForOperation: true });
		signal.throwIfAborted();
		if (!started.started) throw new Error(`Ollama start: ${started.reason}`);
	}

	/** Start against one caller-selected store; acceptance harnesses use this on an isolated port. */
	startWithModelsStore(modelsDir: string): Promise<RuntimeStartResult> {
		return this._startServer(modelsDir);
	}

	/** Resource hygiene only: stops the pi-managed serve process; never deletes anything. */
	stop(): { stopped: boolean } {
		this._starts.retire();
		const child = this._child;
		if (!child) return { stopped: false };
		this._child = undefined;
		this._childModelsDir = undefined;
		this._ownsListener = false;
		terminateManagedRuntimeProcess(child as ChildProcess);
		return { stopped: true };
	}

	/** Retain the owning process while an operation or its shutdown is pending. */
	retainForOperation(): void {
		this._child?.ref();
	}

	/** Stop a child owned by this instance and wait for its terminal event before replacement. */
	async stopAndWait(): Promise<boolean> {
		const child = this._child;
		if (!child) return false;
		this._starts.retire();
		this._child = undefined;
		this._childModelsDir = undefined;
		this._ownsListener = false;
		child.ref();
		const diagnostics: string[] = [];
		const terminal = await waitForChildProcessWithTermination(child as ChildProcess, {
			signal: AbortSignal.abort(),
			timeoutMs: 10_000,
			killGraceMs: LOCAL_RUNTIME_KILL_GRACE_MS,
			onDiagnostic: (message) => diagnostics.push(message),
		});
		if (diagnostics.length) throw new Error(`Ollama shutdown failed: ${diagnostics.join("; ")}`);
		if (
			terminal.reason === "timeout" ||
			(child.exitCode == null && child.signalCode == null && child.pid !== undefined && isProcessAlive(child.pid))
		)
			throw new Error("Ollama process remained alive after shutdown");
		return true;
	}

	/** The version served by the active endpoint, not a guessed local binary version. */
	async version(signal?: AbortSignal): Promise<string> {
		const response = await this._fetch(`${this._baseUrl}/api/version`, {
			signal: requestTimeout(signal),
		});
		if (!response.ok) throw new Error(`Ollama version request failed: HTTP ${response.status}`);
		const data: unknown = await response.json();
		if (!data || typeof data !== "object" || !("version" in data) || typeof data.version !== "string")
			throw new Error("Ollama version response is invalid");
		return data.version;
	}

	private async _tags(signal: AbortSignal): Promise<Response> {
		const response = await this._fetch(`${this._baseUrl}/api/tags`, { signal });
		if (!response.ok) throw new Error(`ollama list failed: HTTP ${response.status}`);
		return response;
	}

	async list(signal?: AbortSignal): Promise<InstalledLocalModel[]> {
		return parseOllamaTags(await this._tags(requestTimeout(signal)));
	}

	async listResidentModels(): Promise<InstalledLocalModel[]> {
		const response = await this._fetch(`${this._baseUrl}/api/ps`, { signal: AbortSignal.timeout(10_000) });
		if (!response.ok) throw new Error(`ollama ps failed: HTTP ${response.status}`);
		const data = (await response.json()) as { models?: OllamaPsModel[] };
		return (data.models ?? [])
			.map((model) => ({ name: model.name ?? model.model, sizeBytes: model.size_vram ?? model.size ?? 0 }))
			.filter((model): model is InstalledLocalModel => typeof model.name === "string" && model.name.length > 0);
	}

	async ensureResident(model: string): Promise<{ ok: boolean; error?: string }> {
		return this._postKeepAlive(model, this._profile.keepAlive);
	}

	async releaseResident(model: string): Promise<{ ok: boolean; error?: string }> {
		return this._postKeepAlive(model, 0);
	}

	private _postKeepAlive(model: string, keepAlive: string | number) {
		return this._requestModelMutation(
			"generate",
			{
				model,
				prompt: "",
				stream: false,
				keep_alive: keepAlive,
				options: { num_predict: 0 },
			},
			AbortSignal.timeout(60_000),
		);
	}

	private async _modelRequest(
		operation: "generate" | "show" | "create" | "delete" | "pull",
		body: object,
		signal?: AbortSignal,
	): Promise<Response> {
		const response = await this._fetch(`${this._baseUrl}/api/${operation}`, {
			method: operation === "delete" ? "DELETE" : "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			signal,
		});
		if (!response.ok) {
			const detail = await response.text().catch(() => "");
			throw new Error(
				operation === "generate"
					? `HTTP ${response.status}: ${detail}`
					: `${operation} failed: HTTP ${response.status} ${detail}`,
			);
		}
		return response;
	}

	async show(
		ref: string,
		signal?: AbortSignal,
	): Promise<{ ok: true; info: OllamaModelInfo } | { ok: false; error: string }> {
		try {
			const response = await this._modelRequest("show", { model: ref }, requestTimeout(signal));
			const data = (await response.json()) as { model_info?: Record<string, unknown>; capabilities?: unknown };
			const capabilities = Array.isArray(data.capabilities)
				? data.capabilities.filter((item): item is string => typeof item === "string")
				: [];
			return { ok: true, info: { modelInfo: data.model_info ?? {}, capabilities } };
		} catch (error) {
			return modelRequestFailure(error);
		}
	}

	private async _requestModelMutation(
		operation: "create" | "delete" | "generate",
		body: object,
		signal?: AbortSignal,
	): Promise<{ ok: true } | { ok: false; error: string }> {
		try {
			await this._modelRequest(operation, body, signal);
			return { ok: true };
		} catch (error) {
			return modelRequestFailure(error);
		}
	}

	async createModel(
		args: OllamaCreateModelInput,
		signal?: AbortSignal,
	): Promise<{ ok: true } | { ok: false; error: string }> {
		const { name, ...definition } = args;
		return this._requestModelMutation(
			"create",
			{ model: name, ...definition, stream: false },
			requestTimeout(signal, 60_000),
		);
	}

	/** Pull a model through the server API (weights land in the SERVER's models dir). */
	async pull(
		ref: string,
		onProgress?: (status: string) => void,
		signal?: AbortSignal,
	): Promise<{ ok: boolean; error?: string }> {
		try {
			const response = await this._modelRequest("pull", { model: ref, stream: true }, signal);
			if (!response.body) throw new Error(`pull failed: HTTP ${response.status} `);
			const decoder = new TextDecoder();
			const lines = new StreamingLineDecoder(MAX_OLLAMA_PULL_LINE_CHARS, { lineEndings: "lf" });
			let lastStatus = "";
			let errorMessage: string | undefined;
			const handleLine = (line: string): void => {
				if (!line.trim()) return;
				try {
					const event = JSON.parse(line) as { status?: string; error?: string };
					if (typeof event.error === "string" && event.error) errorMessage = redactKnownSecrets(event.error);
					if (typeof event.status === "string" && event.status && event.status !== lastStatus) {
						lastStatus = event.status;
						onProgress?.(redactKnownSecrets(event.status));
					}
				} catch {
					// partial line noise
				}
			};
			const reader = response.body.getReader();
			let complete = false;
			try {
				while (!complete) {
					const chunk = await reader.read();
					complete = chunk.done;
					for (const line of lines.pushBytes(decoder, chunk)) handleLine(line);
				}
			} finally {
				if (!complete) void reader.cancel().catch(() => {});
				reader.releaseLock();
			}
			if (errorMessage) return { ok: false, error: errorMessage };
			return lastStatus === "success"
				? { ok: true }
				: { ok: false, error: redactKnownSecrets(`pull ended with: ${lastStatus || "unknown"}`) };
		} catch (error) {
			return modelRequestFailure(error);
		}
	}

	/** EXPLICIT user action only — callers must have shown what gets deleted and confirmed. */
	async remove(ref: string): Promise<{ ok: boolean; error?: string }> {
		return this._requestModelMutation("delete", { model: ref });
	}
}

export interface TransformersRuntimeStatus {
	runtimeInstalled: boolean;
	serverUp: boolean;
	baseUrl: string;
	modelId: string;
	venvDir: string;
	cacheDir: string;
	serverScriptPath: string;
}

export class TransformersRuntime {
	private readonly _agentDir: string;
	private readonly _modelId: string;
	private readonly _baseUrl: string;
	private readonly _fetch: typeof fetch;
	private readonly _spawn: NonNullable<LocalRuntimeDeps["spawnFn"]>;
	private readonly _exists: (path: string) => boolean;
	private readonly _sleep: (ms: number) => Promise<void>;
	private readonly _platform: () => string;
	private readonly _runCommand: RuntimeCommandRunner;
	private readonly _serverScriptPath: string;
	private readonly _starts = new SerializedOperationCoordinator<RuntimeStartResult>();
	private _proc?: Pick<ChildProcess, "pid" | "kill" | "unref" | "on">;

	constructor(args: { agentDir: string; modelId: string; baseUrl?: string; deps?: LocalRuntimeDeps }) {
		this._agentDir = args.agentDir;
		this._modelId = args.modelId;
		this._baseUrl = resolveTransformersBaseUrl(args.modelId, args.baseUrl);
		[this._fetch, this._spawn, this._exists, this._sleep] = resolveRuntimeLifecycleDependencies(args.deps);
		this._platform = args.deps?.platform ?? osPlatform;
		this._runCommand = args.deps?.runCommand ?? runCommandDefault;
		this._serverScriptPath =
			args.deps?.transformersServerScriptPath ?? join(getBundledResourcesDir(), TRANSFORMERS_SERVER_RELATIVE_PATH);
	}

	get lifetime(): AbortSignal {
		return this._starts.signal;
	}

	get baseUrl(): string {
		return this._baseUrl;
	}

	get modelId(): string {
		return this._modelId;
	}

	get runtimeDir(): string {
		return agentRuntimesDir(TRANSFORMERS_RUNTIME_DIR_NAME, this._agentDir);
	}

	get venvDir(): string {
		return join(this.runtimeDir, TRANSFORMERS_VENV_DIR_NAME);
	}

	get cacheDir(): string {
		return agentModelsDir("huggingface", this._agentDir);
	}

	get pythonPath(): string {
		return venvExecutable(this.venvDir, this._platform(), "python");
	}

	private runtimeEnv(): NodeJS.ProcessEnv {
		const venvBin = dirname(this.pythonPath);
		return {
			...process.env,
			VIRTUAL_ENV: this.venvDir,
			PATH: `${venvBin}${delimiter}${process.env.PATH ?? ""}`,
			PYTHONNOUSERSITE: "1",
			HF_HOME: this.cacheDir,
			HUGGINGFACE_HUB_CACHE: join(this.cacheDir, "hub"),
			TRANSFORMERS_CACHE: join(this.cacheDir, "transformers"),
			HF_HUB_DISABLE_TELEMETRY: "1",
		};
	}

	private async serverUp(): Promise<boolean> {
		try {
			const response = await this._fetch(`${this._baseUrl}/health`, {
				signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
			});
			if (!response.ok) return false;
			const body = (await response.json().catch(() => undefined)) as { model?: unknown } | undefined;
			return body?.model === this._modelId;
		} catch {
			return false;
		}
	}

	async detect(): Promise<TransformersRuntimeStatus> {
		const serverUp = await this.serverUp();
		return {
			runtimeInstalled: this._exists(this.pythonPath) && (serverUp || (await this.runtimeDependenciesInstalled())),
			serverUp,
			baseUrl: this._baseUrl,
			modelId: this._modelId,
			venvDir: this.venvDir,
			cacheDir: this.cacheDir,
			serverScriptPath: this._serverScriptPath,
		};
	}

	private pythonCandidates(): Array<{ command: string; args: string[] }> {
		const envPython = process.env.PYTHON?.trim();
		const envCandidates = envPython ? [{ command: envPython, args: [] }] : [];
		return this._platform() === "win32"
			? [...envCandidates, { command: "py", args: ["-3"] }, { command: "python", args: [] }]
			: [...envCandidates, { command: "python", args: [] }, { command: "python3", args: [] }];
	}

	private async findPython(): Promise<{ command: string; args: string[] } | undefined> {
		for (const candidate of this.pythonCandidates()) {
			const result = await this._runCommand(candidate.command, [...candidate.args, "--version"]);
			if (result.ok) return candidate;
		}
		return undefined;
	}

	private torchInstallArgs(): string[] {
		if (this._platform() === "darwin") {
			return ["-m", "pip", "install", `torch==${TORCH_PINNED_VERSION}`];
		}
		return [
			"-m",
			"pip",
			"install",
			`torch==${TORCH_PINNED_VERSION}+cpu`,
			"--index-url",
			"https://download.pytorch.org/whl/cpu",
		];
	}

	private async runPython(args: string[], onProgress?: (status: string) => void): Promise<RuntimeCommandResult> {
		return this._runCommand(this.pythonPath, args, {
			env: this.runtimeEnv(),
			onOutput: onProgress
				? (chunk) => {
						const line = chunk.trim();
						if (line) onProgress(line);
					}
				: undefined,
		});
	}

	private async runtimeDependenciesInstalled(): Promise<boolean> {
		if (!this._exists(this.pythonPath)) return false;
		const modules = JSON.stringify(TRANSFORMERS_REQUIRED_MODULES);
		const result = await this.runPython([
			"-c",
			`import importlib.util, sys; missing = [name for name in ${modules} if importlib.util.find_spec(name) is None]; sys.exit(1 if missing else 0)`,
		]);
		return result.ok;
	}

	private readPyvenvHome(): string | undefined {
		const pyvenvCfg = join(this.venvDir, "pyvenv.cfg");
		if (!this._exists(pyvenvCfg)) return undefined;
		try {
			const text = readFileSync(pyvenvCfg, "utf8");
			const homeLine = text
				.split(/\r?\n/)
				.map((line) => line.trim())
				.find((line) => line.toLowerCase().startsWith("home ="));
			return homeLine?.slice(homeLine.indexOf("=") + 1).trim() || undefined;
		} catch {
			return undefined;
		}
	}

	private async venvInterpreterCoherent(): Promise<boolean> {
		const pyvenvHome = this.readPyvenvHome();
		if (!pyvenvHome) return false;
		const base = await this.runPython(["-c", "import sys; print(sys.base_prefix or sys.prefix)"]);
		if (!base.ok) return false;
		const basePrefix = base.stdout.trim();
		if (!basePrefix) return true;
		return pyvenvHome === basePrefix || pyvenvHome.startsWith(basePrefix) || basePrefix.startsWith(pyvenvHome);
	}

	private async venvHealthy(): Promise<boolean> {
		const pip = await this.runPython(["-m", "pip", "--version"]);
		return pip.ok && (await this.venvInterpreterCoherent());
	}

	private linuxVenvPackageCommand(): string {
		try {
			const osRelease = readFileSync("/etc/os-release", "utf8").toLowerCase();
			if (osRelease.includes("alpine")) return "sudo apk add python3 py3-pip";
			if (osRelease.includes("fedora") || osRelease.includes("rhel") || osRelease.includes("centos")) {
				return "sudo dnf install python3";
			}
		} catch {
			// fall through to the most common Debian/Ubuntu package split.
		}
		return "sudo apt install python3-venv";
	}

	private venvInstallHint(): string {
		if (this._platform() === "darwin") return "install Python from python.org or run: brew install python";
		if (this._platform() === "win32") return "install Python 3 from python.org, then run: py -3 -m venv <path>";
		if (this._platform() === "linux") return this.linuxVenvPackageCommand();
		return "install Python with venv/ensurepip support for this platform";
	}

	private venvFailure(error: string | undefined): { ok: false; error: string } {
		return {
			ok: false,
			error: `venv-fail: ${runtimeCommandErrorTail(error)}. Install Python venv support: ${this.venvInstallHint()}`,
		};
	}

	private async createVenv(onProgress?: (status: string) => void): Promise<{ ok: boolean; error?: string }> {
		const python = await this.findPython();
		if (!python) return { ok: false, error: "python-missing" };
		onProgress?.(interfaceText().localModels.installProgress.creatingVenv(this.venvDir));
		const venv = await this._runCommand(python.command, [...python.args, "-m", "venv", this.venvDir]);
		if (!venv.ok) return this.venvFailure(venv.error ?? venv.stderr);
		if (!this._exists(this.pythonPath)) return this.venvFailure(`${this.pythonPath} was not created`);
		return { ok: true };
	}

	private async repairExistingVenv(onProgress?: (status: string) => void): Promise<{ ok: boolean; error?: string }> {
		if (await this.venvHealthy()) return { ok: true };
		onProgress?.(interfaceText().localModels.installProgress.repairingVenv);
		const ensurepip = await this.runPython(["-m", "ensurepip", "--upgrade"], onProgress);
		if (ensurepip.ok && (await this.venvHealthy())) return { ok: true };
		onProgress?.(interfaceText().localModels.installProgress.recreatingVenv);
		rmSync(this.venvDir, { recursive: true, force: true });
		return this.createVenv(onProgress);
	}

	private async ensurePipAvailable(onProgress?: (status: string) => void): Promise<{ ok: boolean; error?: string }> {
		const pip = await this.runPython(["-m", "pip", "--version"]);
		if (pip.ok) return { ok: true };
		onProgress?.(interfaceText().localModels.installProgress.bootstrappingPip);
		const ensurepip = await this.runPython(["-m", "ensurepip", "--upgrade"], onProgress);
		if (!ensurepip.ok) return this.venvFailure(ensurepip.error ?? ensurepip.stderr);
		const verified = await this.runPython(["-m", "pip", "--version"]);
		return verified.ok ? { ok: true } : this.venvFailure(verified.error ?? verified.stderr);
	}

	async installManaged(onProgress?: (status: string) => void): Promise<{ ok: boolean; error?: string }> {
		mkdirSync(this.runtimeDir, { recursive: true });
		mkdirSync(this.cacheDir, { recursive: true });
		if (this._exists(this.pythonPath)) {
			const repaired = await this.repairExistingVenv(onProgress);
			if (!repaired.ok) return repaired;
		}
		if (!this._exists(this.pythonPath)) {
			const created = await this.createVenv(onProgress);
			if (!created.ok) return created;
		}
		const pipReady = await this.ensurePipAvailable(onProgress);
		if (!pipReady.ok) return pipReady;

		const messages = interfaceText().localModels.installProgress;
		for (const [step, message, args] of [
			["pip-upgrade", messages.upgradingPip, ["-m", "pip", "install", "--upgrade", "pip"]],
			[
				"transformers-install",
				messages.installingPackages,
				["-m", "pip", "install", ...TRANSFORMERS_PINNED_PACKAGES],
			],
			["torch-install", messages.installingTorch, this.torchInstallArgs()],
		] as const) {
			onProgress?.(message);
			const result = await this.runInstallStep(step, [...args], onProgress);
			if (!result.ok) return result;
		}
		return this.runInstallStep("verify", [
			"-c",
			"import torch, transformers, huggingface_hub; print(transformers.__version__)",
		]);
	}

	private async runInstallStep(step: string, args: string[], onProgress?: (status: string) => void) {
		const result = await this.runPython(args, onProgress);
		return result.ok
			? { ok: true }
			: { ok: false, error: `${step}-fail: ${runtimeCommandErrorTail(result.error ?? result.stderr)}` };
	}

	async downloadModel(onProgress?: (status: string) => void): Promise<{ ok: boolean; error?: string }> {
		if (!this._exists(this.pythonPath)) return { ok: false, error: "runtime-missing" };
		if (!(await this.runtimeDependenciesInstalled())) return { ok: false, error: "runtime-dependencies-missing" };
		if (!this._exists(this._serverScriptPath))
			return { ok: false, error: `server-script-missing: ${this._serverScriptPath}` };
		mkdirSync(this.cacheDir, { recursive: true });
		onProgress?.(interfaceText().localModels.installProgress.downloadingModel(this._modelId, this.cacheDir));
		return this.runInstallStep(
			"download",
			[this._serverScriptPath, "--model-id", this._modelId, "--cache-dir", this.cacheDir, "--download-only"],
			onProgress,
		);
	}

	start(): Promise<RuntimeStartResult> {
		return this._starts.run("transformers", (isCurrent) => this.startOnce(isCurrent));
	}

	private async startOnce(isCurrent: () => boolean): Promise<RuntimeStartResult> {
		if (!isCurrent()) return cancelledRuntimeStart();
		const serverUp = await this.serverUp();
		if (!isCurrent()) return cancelledRuntimeStart();
		if (serverUp) return { started: false, reason: "already_running" };
		if (!this._exists(this.pythonPath)) return { started: false, reason: "runtime_missing" };
		if (!this._exists(this._serverScriptPath)) return { started: false, reason: "server_script_missing" };
		mkdirSync(this.cacheDir, { recursive: true });
		const env = this.runtimeEnv();
		if (!isCurrent()) return cancelledRuntimeStart();
		const server = new URL(this._baseUrl);
		this._proc = this._spawn(
			this.pythonPath,
			[
				this._serverScriptPath,
				"--model-id",
				this._modelId,
				"--host",
				server.hostname,
				"--port",
				server.port || (server.protocol === "https:" ? "443" : "80"),
				"--cache-dir",
				this.cacheDir,
			],
			{ detached: process.platform !== "win32", env, stdio: "ignore" },
		);
		this._proc.unref?.();
		return awaitRuntimeStart({
			attempts: TRANSFORMERS_START_POLL_ATTEMPTS,
			serverUp: () => this.serverUp(),
			sleep: this._sleep,
			isCurrent,
			onTimeout: () => this.stop(),
		});
	}

	stop(): { stopped: boolean } {
		this._starts.retire();
		const child = this._proc;
		if (!child) return { stopped: false };
		this._proc = undefined;
		terminateManagedRuntimeProcess(child as ChildProcess);
		return { stopped: true };
	}

	installGuide(): string[] {
		return interfaceText().localModels.models.installGuide.transformers({
			venvDir: this.venvDir,
			cacheDir: this.cacheDir,
			pythonPath: this.pythonPath,
			packages: TRANSFORMERS_PINNED_PACKAGES.join(" "),
			torchArgs: this.torchInstallArgs().join(" "),
		});
	}
}
