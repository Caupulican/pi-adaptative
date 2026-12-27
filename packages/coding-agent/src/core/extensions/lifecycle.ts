import { basename, dirname } from "node:path";
import type { SourceInfo } from "../../kernel/source-info.ts";
import { runSettlesWithin } from "../../kernel/timer-port.ts";
import { canonicalizePath, resolvePath } from "../../utils/paths.ts";
import type { Extension, ExtensionRuntime, LoadExtensionsResult } from "./types.ts";

/** Both reload phases reject the same bounded extension-load diagnostic. */
export function assertNoExtensionReloadErrors(
	errors: LoadExtensionsResult["errors"],
	phase: "preflight" | "doctor",
): void {
	if (errors.length === 0) return;
	const summary = errors
		.slice(0, 6)
		.map((error) => `${error.path}: ${error.error}`)
		.join("; ");
	throw new Error(`Extension reload failed ${phase}: ${summary}`);
}

const EXTENSION_DISPOSAL_TIMEOUT_MS = 5_000;
const inactiveExtensions = new WeakSet<object>();

export function isExtensionGenerationInactive(extension: Extension): boolean {
	return inactiveExtensions.has(extension) || inactiveExtensions.has(extension.disposers);
}

/**
 * Unsubscribe a replaced extension generation's event handlers and invoke every disposer within
 * one bounded deadline. This lifecycle owner is intentionally independent from extension module
 * loading so ordinary session construction does not pull the loader's bundled SDK graph into
 * memory merely to release an already-loaded generation.
 */
export async function disposeExtensionEventSubscriptions(
	extensions: Extension[],
	options: { deactivate?: boolean; timeoutMs?: number } = {},
): Promise<void> {
	const deadline = Date.now() + (options.timeoutMs ?? EXTENSION_DISPOSAL_TIMEOUT_MS);
	for (const extension of extensions) {
		if (options.deactivate ?? true) {
			inactiveExtensions.add(extension);
			inactiveExtensions.add(extension.disposers);
		}
		// Dispose is unsubscribe + disposer invocation ONLY. It must never clear the extension's
		// own registries (tools/commands/etc.): this function is shared by every dispose caller
		// (resource-loader reload paths, runtime-builder, the lazy-load deactivate:false retry
		// path), not just factory-throw rollback. Rollback of a doomed registration is the
		// factory-load transaction's job (see ExtensionLoadRuntimeSnapshot in factory-runtime.ts).
		for (const unsubscribe of extension.eventUnsubscribes) {
			try {
				unsubscribe();
			} catch {
				// Disposal must never break a reload.
			}
		}
		extension.eventUnsubscribes.length = 0;

		for (const disposer of extension.disposers) {
			try {
				const result = disposer();
				if (result === undefined) continue;
				const completion = Promise.resolve(result).catch(() => undefined);
				const remainingMs = Math.max(0, deadline - Date.now());
				if (remainingMs === 0) continue;
				await runSettlesWithin(completion, remainingMs);
			} catch {
				// Disposal must never break a reload.
			}
		}
		extension.disposers.length = 0;
	}
}

/** Remove evicted extension ownership records from the shared runtime after shutdown/disposal. */
export function purgeEvictedExtensionsFromRuntime(rt: ExtensionRuntime, evicted: readonly Extension[]): void {
	const prune = <T>(
		byPath: Map<string, Set<T>>,
		byOwner: WeakMap<object, Set<T>> | undefined,
		owner: object,
		p: string,
	) => {
		const owned = byOwner?.get(owner);
		const set = byPath.get(p);
		if (owned && set) {
			for (const item of owned) set.delete(item);
			if (set.size === 0) byPath.delete(p);
		} else if (!byOwner) byPath.delete(p);
		byOwner?.delete(owner);
	};
	for (const ext of evicted) {
		prune(rt.memoryProvidersByExtension, rt.memoryProvidersByOwner, ext.disposers, ext.path);
		prune(rt.contextMemoryProvidersByExtension, rt.contextMemoryProvidersByOwner, ext.disposers, ext.path);
		(rt.activeGenerationOwners as Set<object> | undefined)?.delete(ext.disposers);
		rt.loadingGenerationOwners?.delete(ext.disposers);
		rt.pendingProviderRegistrations = rt.pendingProviderRegistrations.filter(
			(e) => e.owner !== ext.disposers && e.extensionPath !== ext.path,
		);
		for (const [name, reg] of rt.providerRegistrations)
			if (reg.owner === ext.disposers || reg.extensionPath === ext.path) rt.providerRegistrations.delete(name);
		for (const [ns, owner] of rt.extensionStorageOwners) if (owner === ext) rt.extensionStorageOwners.delete(ns);
	}
}

/** Drop `resources_discover`-contributed entries owned by evicted extensions unless also enabled elsewhere. */
export function stripEvictedExtensionResources(
	cwd: string,
	evicted: readonly Extension[],
	target: {
		extensionSkillSourceInfos: Map<string, SourceInfo>;
		extensionPromptSourceInfos: Map<string, SourceInfo>;
		extensionThemeSourceInfos: Map<string, SourceInfo>;
		lastSkillPaths: string[];
		lastPromptPaths: string[];
		lastThemePaths: string[];
	},
	resolved: {
		skills: Array<{ path: string; enabled: boolean }>;
		prompts: Array<{ path: string; enabled: boolean }>;
		themes: Array<{ path: string; enabled: boolean }>;
	},
): { lastSkillPaths: string[]; lastPromptPaths: string[]; lastThemePaths: string[] } {
	const lbl = (p: string) =>
		`extension:${p.startsWith("<") ? p.replace(/[<>]/g, "") : basename(p).replace(/\.(ts|js)$/, "")}`;
	const owns = (info: SourceInfo) =>
		evicted.some((ext) => {
			if (info.source !== lbl(ext.path) && info.source !== lbl(ext.resolvedPath)) return false;
			if (ext.path.startsWith("<")) return info.baseDir === undefined;
			if (!info.baseDir) return false;
			const base = canonicalizePath(resolvePath(info.baseDir, cwd));
			return base === canonicalizePath(dirname(ext.path)) || base === canonicalizePath(dirname(ext.resolvedPath));
		});
	const next = {
		lastSkillPaths: target.lastSkillPaths,
		lastPromptPaths: target.lastPromptPaths,
		lastThemePaths: target.lastThemePaths,
	};
	for (const [sk, pk, keep] of [
		["extensionSkillSourceInfos", "lastSkillPaths", resolved.skills],
		["extensionPromptSourceInfos", "lastPromptPaths", resolved.prompts],
		["extensionThemeSourceInfos", "lastThemePaths", resolved.themes],
	] as const) {
		const store = target[sk];
		const kept = new Set(keep.filter((r) => r.enabled).map((r) => canonicalizePath(r.path)));
		const dropped = new Set<string>();
		for (const [p, info] of store) {
			if (!owns(info)) continue;
			store.delete(p);
			const c = canonicalizePath(p);
			if (!kept.has(c)) dropped.add(c);
		}
		if (dropped.size > 0) next[pk] = next[pk].filter((p) => !dropped.has(canonicalizePath(p)));
	}
	return next;
}

/** Drop revoked tools from cached maps and active agent state after a policy drift error. */
export function pruneToolSurfaceAfterPolicyDrift<
	D extends { sourceInfo?: SourceInfo; owner?: object },
	T extends { name: string },
>(
	defs: Map<string, D>,
	registry: Map<string, T>,
	snippets: Map<string, string>,
	guidelines: Map<string, string[]>,
	tools: T[],
	prevDefs: Map<string, D>,
	deniedOwners: ReadonlySet<object>,
	isAllowed: (name: string) => boolean,
): {
	_toolDefinitions: Map<string, D>;
	_toolRegistry: Map<string, T>;
	_toolPromptSnippets: Map<string, string>;
	_toolPromptGuidelines: Map<string, string[]>;
	tools: T[];
	hasError: boolean;
	error: unknown;
} {
	const isExt = (s?: SourceInfo) =>
		Boolean(s && s.source !== "builtin" && !(s.source === "sdk" && /^<(?:sdk|memory):/.test(s.path)));
	const memo = new Map<string, boolean>();
	let hasError = false;
	let firstError: unknown;
	const keep = (n: string): boolean => {
		const cached = memo.get(n);
		if (cached !== undefined) return cached;
		let allowed = false;
		try {
			allowed = isAllowed(n);
		} catch (error) {
			if (!hasError) {
				hasError = true;
				firstError = error;
			}
			allowed = false;
		}
		let kept = allowed;
		if (kept && deniedOwners.size > 0) {
			const entry = prevDefs.get(n);
			kept = !isExt(entry?.sourceInfo) || (entry?.owner !== undefined && !deniedOwners.has(entry.owner));
		}
		memo.set(n, kept);
		return kept;
	};
	const prune = <V>(m: Map<string, V>) => new Map([...m].filter(([n]) => keep(n)));
	return {
		_toolDefinitions: prune(defs),
		_toolRegistry: prune(registry),
		_toolPromptSnippets: prune(snippets),
		_toolPromptGuidelines: prune(guidelines),
		tools: tools.filter((t) => keep(t.name)),
		hasError,
		error: firstError,
	};
}
