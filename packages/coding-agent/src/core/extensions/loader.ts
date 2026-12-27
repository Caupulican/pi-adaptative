/**
 * Extension loader - loads TypeScript extension modules using jiti.
 *
 */

import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti/static";
import { createEventBus, type EventBus } from "../../kernel/event-bus.ts";
import { runSettlesWithin } from "../../kernel/timer-port.ts";
import { extensionToolNameError } from "../../kernel/turn-origin.ts";
import { resolvePath } from "../../utils/paths.ts";
import { scheduleTransformCacheRetention } from "../storage/agent-disk-retention.ts";
import { cacheFile } from "../storage/agent-paths.ts";
import { CONFIG_DIR_NAME, getAgentDir, isBunBinary } from "../storage/runtime-config.ts";
import { resolveExtensionIndexEntry } from "./entry-resolution.ts";
import {
	createExtension,
	createExtensionRuntime,
	EXTENSION_FACTORY_TIMEOUT_MS,
	isExtensionOwnerActive,
	runExtensionFactory,
} from "./factory-runtime.ts";
import { isExtensionGenerationInactive } from "./lifecycle.ts";
import { markToolOnlyExtension } from "./tool-only-api.ts";
import type { Extension, ExtensionFactory, ExtensionRuntime, LoadExtensionsResult, ToolDefinition } from "./types.ts";
import {
	extensionModuleAliases,
	getHostExtensionModules,
	PI_AGENT_CORE_EXTENSION_SUBPATHS,
	PI_AI_EXTENSION_SUBPATHS,
	PI_TUI_EXTENSION_SUBPATHS,
} from "./virtual-modules.ts";

export { createExtensionRuntime, loadExtensionFromFactory } from "./factory-runtime.ts";

function uniquePaths(paths: string[]): string[] {
	return [...new Set(paths)];
}

function safeRealpath(filePath: string): string {
	try {
		return fs.realpathSync(filePath);
	} catch {
		return filePath;
	}
}

/**
 * Get aliases for jiti (used in Node.js/development mode).
 * In Bun binary mode, virtualModules is used instead.
 */
let _aliases: Record<string, string> | null = null;

function getAliases(): Record<string, string> {
	if (_aliases) return _aliases;

	const loaderFile = fileURLToPath(import.meta.url);
	const realLoaderFile = safeRealpath(loaderFile);
	const __dirname = path.dirname(loaderFile);
	const realDirname = path.dirname(realLoaderFile);
	const packageIndex = [
		path.resolve(__dirname, "../..", "index.ts"),
		path.resolve(__dirname, "../..", "index.js"),
	].find((candidate) => fs.existsSync(candidate));
	if (!packageIndex) throw new Error("Unable to resolve the coding-agent package entry");

	const moduleRequires = uniquePaths([loaderFile, realLoaderFile]).map((file) => createRequire(file));
	const resolveModule = (specifier: string): string => {
		for (const moduleRequire of moduleRequires) {
			try {
				return moduleRequire.resolve(specifier);
			} catch {
				// Try the next resolution base. Linked global installs may resolve the
				// loader through the global symlink path while workspace dependencies are
				// hoisted beside the real source path.
			}
		}
		return fileURLToPath(import.meta.resolve(specifier));
	};

	const typeboxEntry = resolveModule("typebox");
	const typeboxCompileEntry = resolveModule("typebox/compile");
	const typeboxValueEntry = resolveModule("typebox/value");

	const packagesRoots = uniquePaths([
		path.resolve(__dirname, "../../../../"),
		path.resolve(realDirname, "../../../../"),
	]);
	const resolveWorkspaceOrImport = (workspaceRelativePath: string, specifier: string): string => {
		for (const packagesRoot of packagesRoots) {
			const workspacePath = path.join(packagesRoot, workspaceRelativePath);
			if (fs.existsSync(workspacePath)) {
				return workspacePath;
			}
		}
		return resolveModule(specifier);
	};

	const subpaths = (name: string, paths: Record<string, string>) =>
		Object.fromEntries(
			Object.entries(paths).map(([key, file]) => [
				key,
				resolveWorkspaceOrImport(file, `@caupulican/${name}/${key}`),
			]),
		);
	_aliases = extensionModuleAliases<string>({
		agent: packageIndex,
		core: resolveWorkspaceOrImport("coding-agent/src/kernel/index.ts", "@caupulican/pi-agent-core"),
		coreSubpaths: subpaths("pi-agent-core", PI_AGENT_CORE_EXTENSION_SUBPATHS),
		ai: resolveWorkspaceOrImport("ai/src/index.ts", "@caupulican/pi-ai"),
		aiSubpaths: subpaths("pi-ai", PI_AI_EXTENSION_SUBPATHS),
		tui: resolveWorkspaceOrImport("tui/src/index.ts", "@caupulican/pi-tui"),
		tuiSubpaths: subpaths("pi-tui", PI_TUI_EXTENSION_SUBPATHS),
		typebox: typeboxEntry,
		compile: typeboxCompileEntry,
		value: typeboxValueEntry,
	});

	return _aliases;
}

/**
 * How host packages resolve for an extension. Inside a session they are the running program's own
 * modules: the extension shares its singletons, and loading it evaluates only the extension's files.
 * A process whose entry did not register them (a focused loader test, or a program embedding the SDK)
 * has no program to share, so the packages resolve to their workspace source; the Bun binary always
 * registers its modules.
 */
function hostModuleOptions():
	| { virtualModules: Readonly<Record<string, unknown>>; tryNative?: boolean }
	| { alias: Record<string, string> } {
	const virtualModules = getHostExtensionModules();
	if (isBunBinary) {
		if (!virtualModules) throw new Error("The Bun binary entrypoint did not register its host modules");
		return { virtualModules, tryNative: false };
	}
	return virtualModules ? { virtualModules } : { alias: getAliases() };
}

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

async function loadExtensionModule(
	extensionPath: string,
	transformCacheAgentDir: string | undefined,
	opts?: { fresh?: boolean; moduleTimeoutMs?: number },
) {
	const transformCache = transformCacheAgentDir ? cacheFile(transformCacheAgentDir, "jiti-transforms") : false;
	if (transformCache) void scheduleTransformCacheRetention(transformCache);
	const jiti = createJiti(import.meta.url, {
		// A fresh jiti instance is created on every call and moduleCache is disabled so each load
		// evaluates the module from scratch, producing a genuinely new instance with reset top-level
		// state and closures. This is required for hot reload (/reload, /new, /resume, /fork, profile
		// switch): a previous extension generation's module state must never leak into the next one.
		//
		// This is orthogonal to the Babel *transform* step. jiti has its own on-disk fsCache that
		// caches transformed output keyed by a content hash of the source, independent of
		// moduleCache. Pointing it at an explicit, durable directory under the agent dir (instead of
		// jiti's default heuristic, which falls back to a shared OS tmp dir when no node_modules
		// sibling exists next to the extension file) makes unchanged extensions skip Babel on repeat
		// loads while still isolating module state, and edits are still detected automatically via
		// the content hash. Do not hand-roll a second in-memory transform cache on top of this: it
		// would duplicate jiti's own content-hash-validated cache for no benefit. Production loaders
		// pass an explicit agent dir; low-level callers that omit it remain zero-write and skip fsCache.
		moduleCache: false,
		fsCache: transformCache,
		// Host packages resolve to the running program's own modules, never to a second copy of their
		// source: the extension shares the host's singletons and loading it evaluates only its own files.
		...hostModuleOptions(),
	});

	// Every call gets a fresh jiti instance with moduleCache disabled. Do not append a query string:
	// jiti's Windows path resolver treats it as part of the .ts filename.
	const timeoutMs = opts?.moduleTimeoutMs ?? EXTENSION_FACTORY_TIMEOUT_MS;
	const pending = jiti.import(extensionPath, { default: true });
	if (!(await runSettlesWithin(pending, Math.max(0, timeoutMs))))
		throw new Error(`Extension module import timed out after ${timeoutMs}ms: ${extensionPath}`);
	const factory = (await pending) as ExtensionFactory;
	return typeof factory !== "function" ? undefined : factory;
}

export const WORKER_EMPTY_TOOL_GRANT_MESSAGE = "Extension worker grant permits no tools.";

export async function loadExtension(
	extensionPath: string,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	opts?: {
		fresh?: boolean;
		alreadyResolved?: boolean;
		factoryTimeoutMs?: number;
		moduleTimeoutMs?: number;
		agentDir?: string;
		/** Tool names a worker launch profile granted from this file; the extension then loads tool-only. */
		toolOnly?: readonly string[];
		assertAdmitted?: () => void;
	},
): Promise<{ extension: Extension | null; error: string | null }> {
	if (opts?.toolOnly !== undefined && opts.toolOnly.length === 0) {
		return { extension: null, error: WORKER_EMPTY_TOOL_GRANT_MESSAGE };
	}
	const resolvedPath = opts?.alreadyResolved
		? extensionPath
		: resolvePath(extensionPath, cwd, { normalizeUnicodeSpaces: true });
	const resolvedAgentDir = resolvePath(opts?.agentDir ?? getAgentDir());
	const transformCacheAgentDir = opts?.agentDir ? resolvedAgentDir : undefined;

	try {
		opts?.assertAdmitted?.();
		const factory = await loadExtensionModule(resolvedPath, transformCacheAgentDir, opts);
		if (!factory) {
			return { extension: null, error: `Extension does not export a valid factory function: ${extensionPath}` };
		}
		opts?.assertAdmitted?.();

		const extension = createExtension(extensionPath, resolvedPath);
		await runExtensionFactory(factory, extension, runtime, cwd, eventBus, resolvedAgentDir, opts);
		return { extension, error: null };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { extension: null, error: `Failed to load extension: ${message}` };
	}
}

function assertLazyExtensionActive(
	runtime: ExtensionRuntime,
	extension: Extension,
	assertAdmitted?: () => void,
	callAssertAdmitted?: () => void,
): void {
	runtime.assertActive();
	if (isExtensionGenerationInactive(extension) || !isExtensionOwnerActive(runtime, extension.disposers)) {
		throw new Error(`Lazy extension generation is no longer active: ${extension.path}`);
	}
	assertAdmitted?.();
	callAssertAdmitted?.();
	const denial = runtime.getExtensionDenial?.(extension);
	if (denial !== undefined) throw new Error(denial);
}

function createLazyToolDefinition(
	extension: Extension,
	runtime: ExtensionRuntime,
	manifest: LazyToolManifest,
	load: () => Promise<void>,
	assertAdmitted?: () => void,
): ToolDefinition {
	const name = String(manifest.name).trim();
	const definition: ToolDefinition = {
		name,
		label: typeof manifest.label === "string" && manifest.label.trim() ? manifest.label : name,
		description:
			typeof manifest.description === "string" && manifest.description.trim()
				? manifest.description
				: `Lazy extension tool ${name}`,
		parameters: (manifest.parameters ?? defaultLazyToolParameters()) as ToolDefinition["parameters"],
		promptSnippet: typeof manifest.promptSnippet === "string" ? manifest.promptSnippet : undefined,
		promptGuidelines: Array.isArray(manifest.promptGuidelines)
			? manifest.promptGuidelines.filter((item): item is string => typeof item === "string")
			: undefined,
		executionMode:
			manifest.executionMode === "parallel" || manifest.executionMode === "sequential"
				? manifest.executionMode
				: undefined,
		execute: async (toolCallId, params, signal, onUpdate, ctx) => {
			const assertCurrent = () => assertLazyExtensionActive(runtime, extension, assertAdmitted);
			assertCurrent();
			await load();
			assertCurrent();
			const loadedDefinition = extension.tools.get(name)?.definition;
			if (!loadedDefinition || loadedDefinition === definition) {
				throw new Error(`Lazy extension ${extension.path} did not register tool ${name}`);
			}
			return loadedDefinition.execute(toolCallId, params, signal, onUpdate, ctx);
		},
	};
	return definition;
}

function createLazyExtension(
	extensionPath: string,
	resolvedPath: string,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	agentDir: string,
	transformCacheAgentDir: string | undefined,
	lazyTools: LazyToolManifest[],
	toolOnly: readonly string[] | undefined,
	assertAdmitted?: () => void,
): Extension {
	const extension = createExtension(extensionPath, resolvedPath);
	// Marked before the factory has run: a granted lazy tool's very first call already gets the restricted context.
	if (toolOnly !== undefined) markToolOnlyExtension(extension, toolOnly);
	const load = async (callAssertAdmitted?: () => void): Promise<void> => {
		const assertCurrent = () => assertLazyExtensionActive(runtime, extension, assertAdmitted, callAssertAdmitted);
		assertCurrent();
		if (extension.lazy?.loaded) return;
		if (extension.lazy?.loading) {
			await extension.lazy.loading;
			assertCurrent();
			return;
		}

		const loading = (async () => {
			assertCurrent();
			const factory = await loadExtensionModule(resolvedPath, transformCacheAgentDir);
			if (!factory) {
				throw new Error(`Extension does not export a valid factory function: ${extensionPath}`);
			}
			assertCurrent();
			await runExtensionFactory(factory, extension, runtime, cwd, eventBus, agentDir, {
				toolOnly,
				assertAdmitted,
				assertAttemptActive: callAssertAdmitted,
			});
			assertCurrent();
			if (extension.lazy) extension.lazy.loaded = true;
		})();

		if (extension.lazy) extension.lazy.loading = loading;
		try {
			await loading;
			assertCurrent();
		} finally {
			if (extension.lazy) extension.lazy.loading = undefined;
		}
	};

	extension.lazy = { loaded: false, load };
	for (const tool of lazyTools) {
		const name = String(tool.name).trim();
		extension.tools.set(name, {
			definition: createLazyToolDefinition(extension, runtime, tool, load, assertAdmitted),
			sourceInfo: extension.sourceInfo,
		});
	}
	return extension;
}

/**
 * Load extensions from paths.
 */
export async function loadExtensions(
	paths: Array<string | ExtensionLoadSpec>,
	cwd: string,
	eventBus?: EventBus,
	options: { agentDir?: string; alreadyResolved?: boolean } = {},
): Promise<LoadExtensionsResult> {
	const extensions: Extension[] = [];
	const errors: Array<{ path: string; error: string }> = [];
	const resolvedCwd = resolvePath(cwd);
	const resolvedEventBus = eventBus ?? createEventBus();
	const resolvedAgentDir = resolvePath(options.agentDir ?? getAgentDir());
	const transformCacheAgentDir = options.agentDir ? resolvedAgentDir : undefined;
	const runtime = createExtensionRuntime();

	for (const spec of paths) {
		const normalized = typeof spec === "string" ? { path: spec } : spec;
		const extPath = normalized.path;
		const resolvedPath = options.alreadyResolved
			? extPath
			: resolvePath(extPath, resolvedCwd, { normalizeUnicodeSpaces: true });
		const toolOnly = normalized.toolOnly;
		if (toolOnly !== undefined && toolOnly.length === 0) {
			errors.push({ path: extPath, error: WORKER_EMPTY_TOOL_GRANT_MESSAGE });
			continue;
		}
		try {
			normalized.assertAdmitted?.();
		} catch (err) {
			errors.push({ path: extPath, error: err instanceof Error ? err.message : String(err) });
			continue;
		}
		const lazyTools = (normalized.lazyTools ?? inferLazyToolsForExtensionPath(resolvedPath))
			?.filter((tool) => typeof tool.name === "string" && tool.name.trim())
			// A tool-only load never presents another tool of the file, not even as a lazy placeholder.
			.filter((tool) => toolOnly === undefined || toolOnly.includes(String(tool.name).trim()));
		// Extension imports can be CPU-heavy under jiti. Yield around each load so
		// interactive reloads can repaint/status-update instead of freezing the TUI
		// for the whole extension set. Lazy tool manifests skip import entirely here.
		await yieldToEventLoop();
		// A lazy manifest tool takes the registry slot of its name, so a host-reserved name refuses the whole file, as a registration does.
		const refusedTool = (lazyTools ?? [])
			.map((tool) => extensionToolNameError(String(tool.name).trim()))
			.find((error) => error !== undefined);
		if (refusedTool !== undefined) {
			errors.push({ path: extPath, error: refusedTool });
			continue;
		}
		if (lazyTools?.length) {
			extensions.push(
				createLazyExtension(
					extPath,
					resolvedPath,
					resolvedCwd,
					resolvedEventBus,
					runtime,
					resolvedAgentDir,
					transformCacheAgentDir,
					lazyTools,
					toolOnly,
					normalized.assertAdmitted,
				),
			);
			await yieldToEventLoop();
			continue;
		}

		const { extension, error } = await loadExtension(extPath, resolvedCwd, resolvedEventBus, runtime, {
			...(options.alreadyResolved ? { alreadyResolved: true } : {}),
			...(options.agentDir ? { agentDir: resolvedAgentDir } : {}),
			...(toolOnly ? { toolOnly } : {}),
			...(normalized.assertAdmitted ? { assertAdmitted: normalized.assertAdmitted } : {}),
		});
		await yieldToEventLoop();

		if (error) {
			errors.push({ path: extPath, error });
			continue;
		}

		if (extension) {
			extensions.push(extension);
			// A grant names a tool the file must provide; a granted tool the file never registered is reported
			// (the grant stays unfulfilled, nothing else of the file was admitted in its place).
			for (const tool of toolOnly ?? []) {
				if (!extension.tools.has(tool)) {
					errors.push({
						path: extPath,
						error: `Granted worker extension tool '${tool}' was not registered by its extension file.`,
					});
				}
			}
		}
	}

	return {
		extensions,
		errors,
		runtime,
	};
}

export interface LazyToolManifest {
	name?: unknown;
	label?: unknown;
	description?: unknown;
	parameters?: unknown;
	promptSnippet?: unknown;
	promptGuidelines?: unknown;
	executionMode?: unknown;
	/** Optional extension entry this tool belongs to when a package declares multiple entries. */
	extension?: unknown;
}

interface PiManifest {
	extensions?: string[];
	themes?: string[];
	skills?: string[];
	prompts?: string[];
	/** Tool metadata for opt-in lazy extension loading. Factories stay unloaded until one of these tools runs. */
	lazyTools?: LazyToolManifest[];
	/** Alternate nested spelling: { tools: [...] }. */
	lazy?: { tools?: LazyToolManifest[] } | boolean;
}

export interface ExtensionLoadSpec {
	path: string;
	lazyTools?: LazyToolManifest[];
	/** Tool names a worker launch profile granted from this file; the extension then loads tool-only. */
	toolOnly?: readonly string[];
	/** Re-checked immediately before eager import or lazy factory load. */
	assertAdmitted?: () => void;
}

function getManifestLazyTools(manifest: PiManifest | null): LazyToolManifest[] | undefined {
	if (!manifest) return undefined;
	const tools = Array.isArray(manifest.lazyTools)
		? manifest.lazyTools
		: typeof manifest.lazy === "object" && Array.isArray(manifest.lazy.tools)
			? manifest.lazy.tools
			: undefined;
	return tools?.filter((tool) => tool && typeof tool.name === "string" && tool.name.trim());
}

function defaultLazyToolParameters(): ToolDefinition["parameters"] {
	return { type: "object", properties: {}, additionalProperties: false } as ToolDefinition["parameters"];
}

function lazyToolsForEntry(tools: LazyToolManifest[] | undefined, dir: string, entryPath: string, entryCount: number) {
	if (!tools?.length) return undefined;
	const selected = tools.filter((tool) => {
		if (typeof tool.extension !== "string" || !tool.extension.trim()) {
			return entryCount === 1;
		}
		return path.resolve(dir, tool.extension) === entryPath;
	});
	return selected.length > 0 ? selected : undefined;
}

function inferLazyToolsForExtensionPath(resolvedPath: string): LazyToolManifest[] | undefined {
	const dir = path.dirname(resolvedPath);
	const manifest = readPiManifest(path.join(dir, "package.json"));
	const lazyTools = getManifestLazyTools(manifest);
	if (!manifest?.extensions?.length || !lazyTools?.length) return undefined;
	const resolvedEntries = manifest.extensions.map((extPath) => path.resolve(dir, extPath));
	if (!resolvedEntries.includes(resolvedPath)) return undefined;
	return lazyToolsForEntry(lazyTools, dir, resolvedPath, resolvedEntries.length);
}

function readPiManifest(packageJsonPath: string): PiManifest | null {
	try {
		const content = fs.readFileSync(packageJsonPath, "utf-8");
		const pkg = JSON.parse(content);
		if (pkg.pi && typeof pkg.pi === "object") {
			return pkg.pi as PiManifest;
		}
		return null;
	} catch {
		return null;
	}
}

function isExtensionFile(name: string): boolean {
	return name.endsWith(".ts") || name.endsWith(".js");
}

const BUNDLED_EXTENSIONS_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../bundled-resources/extensions",
);

/**
 * Resolve extension entry points from a directory.
 *
 * Checks for:
 * 1. package.json with "pi.extensions" field -> returns declared paths
 * 2. index.ts or index.js -> returns the index file
 *
 * Returns resolved paths or null if no entry points found.
 */
function resolveExtensionEntries(dir: string): ExtensionLoadSpec[] | null {
	// Check for package.json with "pi" field first
	const packageJsonPath = path.join(dir, "package.json");
	if (fs.existsSync(packageJsonPath)) {
		const manifest = readPiManifest(packageJsonPath);
		if (manifest?.extensions?.length) {
			const resolvedEntries = manifest.extensions
				.map((extPath) => path.resolve(dir, extPath))
				.filter((resolvedExtPath) => fs.existsSync(resolvedExtPath));
			if (resolvedEntries.length > 0) {
				const lazyTools = getManifestLazyTools(manifest);
				return resolvedEntries.map((entryPath) => ({
					path: entryPath,
					lazyTools: lazyToolsForEntry(lazyTools, dir, entryPath, resolvedEntries.length),
				}));
			}
		}
	}

	// Check for index.ts or index.js
	const indexEntry = resolveExtensionIndexEntry(dir, BUNDLED_EXTENSIONS_ROOT);
	if (indexEntry) return [{ path: indexEntry }];

	return null;
}

/**
 * Discover extensions in a directory.
 *
 * Discovery rules:
 * 1. Direct files: `extensions/*.ts` or `*.js` → load
 * 2. Subdirectory with index: `extensions/* /index.ts` or `index.js` → load
 * 3. Subdirectory with package.json: `extensions/* /package.json` with "pi" field → load what it declares
 *
 * No recursion beyond one level. Complex packages must use package.json manifest.
 */
function discoverExtensionsInDir(dir: string): ExtensionLoadSpec[] {
	const discovered: ExtensionLoadSpec[] = [];

	try {
		const entries = fs.readdirSync(dir, { withFileTypes: true });

		for (const entry of entries) {
			const entryPath = path.join(dir, entry.name);

			// 1. Direct files: *.ts or *.js
			if ((entry.isFile() || entry.isSymbolicLink()) && isExtensionFile(entry.name)) {
				discovered.push({ path: entryPath });
				continue;
			}

			// 2 & 3. Subdirectories
			if (entry.isDirectory() || entry.isSymbolicLink()) {
				const entries = resolveExtensionEntries(entryPath);
				if (entries) {
					discovered.push(...entries);
				}
			}
		}
	} catch {
		return [];
	}

	return discovered;
}

/**
 * Discover and load extensions from standard locations.
 */
export async function discoverAndLoadExtensions(
	configuredPaths: string[],
	cwd: string,
	agentDir: string = getAgentDir(),
	eventBus?: EventBus,
): Promise<LoadExtensionsResult> {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(agentDir);
	const allPaths: ExtensionLoadSpec[] = [];
	const seen = new Set<string>();

	const addPaths = (paths: Array<string | ExtensionLoadSpec>) => {
		for (const spec of paths) {
			const normalized = typeof spec === "string" ? { path: spec } : spec;
			const resolved = path.resolve(normalized.path);
			if (!seen.has(resolved)) {
				seen.add(resolved);
				allPaths.push(normalized);
			}
		}
	};

	// 1. Project-local extensions: cwd/${CONFIG_DIR_NAME}/extensions/
	const localExtDir = path.join(resolvedCwd, CONFIG_DIR_NAME, "extensions");
	addPaths(discoverExtensionsInDir(localExtDir));

	// 2. Global extensions: agentDir/extensions/
	const globalExtDir = path.join(resolvedAgentDir, "extensions");
	addPaths(discoverExtensionsInDir(globalExtDir));

	// 3. Explicitly configured paths
	for (const p of configuredPaths) {
		const resolved = resolvePath(p, resolvedCwd, { normalizeUnicodeSpaces: true });
		if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
			// Check for package.json with pi manifest or index.ts
			const entries = resolveExtensionEntries(resolved);
			if (entries) {
				addPaths(entries);
				continue;
			}
			// No explicit entries - discover individual files in directory
			addPaths(discoverExtensionsInDir(resolved));
			continue;
		}

		addPaths([resolved]);
	}

	return loadExtensions(allPaths, resolvedCwd, eventBus, { agentDir: resolvedAgentDir });
}
