import type {
	MemoryProviderContract as MemoryProvider,
	ToolDefinitionContract as ToolDefinition,
} from "../../kernel/extension-contracts.ts";
import { neutralizeControls } from "../../kernel/terminal-warnings.ts";
import { causeHeadline } from "../../kernel/utils/error-text.ts";
import type { MemoryPromptBudget } from "../context/memory-prompt-budget.ts";
import {
	DEFAULT_EXTERNAL_MEMORY_EGRESS_POLICY,
	hasSecretLikeMemoryText,
	type MemoryEgressPolicy,
} from "../context/memory-provider-contract.ts";
import { boundedRedactedDiagnosticText } from "../security/secret-text.ts";
import { wrapUntrustedText } from "../security/untrusted-boundary.ts";
import { type MemoryLifecycleContext, type MemoryLifecycleInput, memoryLifecycleContext } from "./memory-provider.ts";

export interface MemoryPrefetchOptions {
	externalEgressPolicy?: MemoryEgressPolicy;
	/** Host-owned provider identities only; names and self-declared local egress do not grant admission. */
	admittedProviders?: ReadonlySet<MemoryProvider>;
}

export interface MemoryManagerOptions {
	/** Maximum time a provider lifecycle call may keep the session waiting. */
	lifecycleTimeoutMs?: number;
	/**
	 * Where the manager's own failure lines go (provider lifecycle failures and failing provider callbacks). The default is stderr; a host
	 * that owns the terminal routes them into its warning channel. A lifecycle line carries its diagnostic, so the host can tell a provider
	 * whose failure it reports itself.
	 */
	report?: (line: string, diagnostic?: MemoryLifecycleDiagnostic) => void;
}

export type MemoryLifecycleOperation =
	| "isAvailable"
	| "initialize"
	| "prefetch"
	| "syncTurn"
	| "onPreCompress"
	| "onSessionEnd"
	| "shutdown";

export interface MemoryLifecycleDiagnostic {
	provider: string;
	operation: MemoryLifecycleOperation;
	status: "timeout" | "error" | "abandoned";
	message: string;
}

const DEFAULT_LIFECYCLE_TIMEOUT_MS = 8_000;
const MAX_LIFECYCLE_DIAGNOSTICS = 32;

type ProviderOperationResult<T> =
	| { status: "ok"; value: T }
	| { status: "timeout" }
	| { status: "error"; error: unknown };

interface AbandonedProviderState {
	pendingOperations: number;
}

/**
 * A provider failure as a diagnostic message: its kind and its own text as one line, known secret shapes masked on the raw bounded text
 * (the shared diagnostic owner scans, masks and cuts it) and only then control characters escaped for the terminal. The kind is part of
 * that line, so it is masked and bounded with the rest. Never throws: a value whose class check, name or conversion throws is named by
 * its type.
 */
function describeProviderError(error: unknown): string {
	let kind: string;
	try {
		const name: unknown = error instanceof Error ? error.name : undefined;
		kind = typeof name === "string" && name.length > 0 ? name : typeof error;
	} catch {
		kind = typeof error;
	}
	const headline = causeHeadline(error);
	const line = headline.length > 0 ? `${kind}: ${headline}` : kind;
	return neutralizeControls(boundedRedactedDiagnosticText(line) ?? typeof error);
}

export class MemoryManager {
	/** Provider identities remain fenced while late timed-out operations are still pending, without retaining them strongly. */
	private static readonly ABANDONED_PROVIDERS = new WeakMap<MemoryProvider, AbandonedProviderState>();
	private readonly providers: MemoryProvider[] = [];
	private readonly activeProviders: Set<string> = new Set();
	private readonly registeredToolNames: Set<string> = new Set();
	private ctx?: MemoryLifecycleContext;
	private systemPromptBlockCache?: { key: string; text: string };
	private readonly lifecycleTimeoutMs: number;
	private readonly lifecycleDiagnostics: MemoryLifecycleDiagnostic[] = [];

	// Core reserved tool names to prevent hijacking or schema corruption.
	private static readonly RESERVED_CORE_TOOL_NAMES = new Set([
		"read",
		"write",
		"grep",
		"find",
		"ls",
		"bash",
		"python",
		"ask_user",
		"skillify",
		"skill_audit",
		"skill_search",
		"skill_open",
	]);

	private readonly report: (line: string, diagnostic?: MemoryLifecycleDiagnostic) => void;

	constructor(options: MemoryManagerOptions = {}) {
		this.report = options.report ?? ((line) => console.error(line));
		const timeout = options.lifecycleTimeoutMs ?? DEFAULT_LIFECYCLE_TIMEOUT_MS;
		if (!Number.isFinite(timeout) || timeout <= 0) {
			throw new Error("Memory lifecycle timeout must be a finite positive number.");
		}
		this.lifecycleTimeoutMs = timeout;
	}

	/** Bounded, source-labelled diagnostics for lifecycle failures; no provider payloads are retained. */
	public getLifecycleDiagnostics(): MemoryLifecycleDiagnostic[] {
		return this.lifecycleDiagnostics.map((diagnostic) => ({ ...diagnostic }));
	}

	/** Activation truth, including providers whose availability check returned false. */
	public isProviderActive(name: string): boolean {
		return this.activeProviders.has(name);
	}

	private recordLifecycleDiagnostic(diagnostic: MemoryLifecycleDiagnostic): void {
		if (this.lifecycleDiagnostics.length >= MAX_LIFECYCLE_DIAGNOSTICS) {
			this.lifecycleDiagnostics.shift();
		}
		this.lifecycleDiagnostics.push(diagnostic);
		this.report(
			`Memory provider ${diagnostic.provider} ${diagnostic.operation} ${diagnostic.status}: ${diagnostic.message}`,
			diagnostic,
		);
	}

	private abandonProvider(provider: MemoryProvider): void {
		// A timed-out Promise cannot be cancelled. Removing the provider prevents a late completion
		// from racing a later hook and makes abandonment the one mandatory recovery path.
		this.activeProviders.delete(provider.name);
		const state = MemoryManager.ABANDONED_PROVIDERS.get(provider) ?? { pendingOperations: 0 };
		state.pendingOperations += 1;
		MemoryManager.ABANDONED_PROVIDERS.set(provider, state);
	}

	private releaseAbandonedProvider(provider: MemoryProvider): void {
		const state = MemoryManager.ABANDONED_PROVIDERS.get(provider);
		if (state === undefined) return;
		state.pendingOperations -= 1;
		if (state.pendingOperations <= 0) MemoryManager.ABANDONED_PROVIDERS.delete(provider);
	}

	private async invokeProvider<T>(
		provider: MemoryProvider,
		operation: MemoryLifecycleOperation,
		callback: () => T | Promise<T>,
	): Promise<ProviderOperationResult<T>> {
		let timeout: ReturnType<typeof setTimeout> | undefined;
		let timedOut = false;
		const operationPromise = Promise.resolve()
			.then(callback)
			.then((value): ProviderOperationResult<T> => ({ status: "ok", value }))
			.catch((error): ProviderOperationResult<T> => ({ status: "error", error }))
			.finally(() => {
				if (timedOut) this.releaseAbandonedProvider(provider);
			});
		const timeoutPromise = new Promise<ProviderOperationResult<T>>((resolve) => {
			timeout = setTimeout(() => {
				timedOut = true;
				this.abandonProvider(provider);
				this.recordLifecycleDiagnostic({
					provider: provider.name,
					operation,
					status: "timeout",
					message: `exceeded ${this.lifecycleTimeoutMs}ms`,
				});
				resolve({ status: "timeout" });
			}, this.lifecycleTimeoutMs);
		});
		try {
			const result = await Promise.race([operationPromise, timeoutPromise]);
			if (result.status === "error") {
				this.recordLifecycleDiagnostic({
					provider: provider.name,
					operation,
					status: "error",
					message: describeProviderError(result.error),
				});
				return { status: "error", error: result.error };
			}
			return result;
		} finally {
			if (timeout !== undefined) clearTimeout(timeout);
		}
	}

	public registerProvider(p: MemoryProvider): void {
		if (this.providers.some((prov) => prov.name === p.name)) {
			throw new Error(`Memory provider ${p.name} is already registered.`);
		}

		if (p.getToolDefinitions) {
			let tools: ToolDefinition[] = [];
			try {
				tools = p.getToolDefinitions() ?? [];
			} catch (err) {
				throw new Error(`Failed to get tool definitions from provider ${p.name}: ${describeProviderError(err)}`);
			}

			for (const tool of tools) {
				if (MemoryManager.RESERVED_CORE_TOOL_NAMES.has(tool.name)) {
					throw new Error(`Memory provider ${p.name} tried to register reserved core tool: ${tool.name}`);
				}
				if (this.registeredToolNames.has(tool.name)) {
					throw new Error(
						`Memory provider tool name collision: ${tool.name} is already registered. First-registration-wins.`,
					);
				}
			}

			for (const tool of tools) {
				this.registeredToolNames.add(tool.name);
			}
		}

		this.providers.push(p);
	}

	public async initializeAll(sessionId: string, input: MemoryLifecycleInput): Promise<void> {
		const ctx = memoryLifecycleContext(input);
		this.ctx = ctx;
		this.activeProviders.clear();
		this.systemPromptBlockCache = undefined;

		for (const p of this.providers) {
			if (MemoryManager.ABANDONED_PROVIDERS.has(p)) {
				this.recordLifecycleDiagnostic({
					provider: p.name,
					operation: "initialize",
					status: "abandoned",
					message: "provider identity was abandoned by an earlier manager generation",
				});
				continue;
			}
			const availability = await this.invokeProvider(p, "isAvailable", () => p.isAvailable());
			if (availability.status !== "ok" || !availability.value) continue;

			const initialized = await this.invokeProvider(p, "initialize", () => p.initialize(sessionId, ctx));
			if (initialized.status === "ok") this.activeProviders.add(p.name);
		}
	}

	private static budgetKey(budget?: MemoryPromptBudget): string {
		return budget === undefined
			? "none"
			: `${budget.enabled}:${budget.compact}:${budget.maxLines}:${budget.maxEstimatedTokens}:${budget.maxChars}`;
	}

	/**
	 * The static block's cache key: the budget plus every active provider's declared block token, so the block
	 * is composed again only when a provider's own rendering policy changed, never per turn.
	 */
	private blockKey(budget?: MemoryPromptBudget): string {
		const tokens: string[] = [];
		for (const p of this.providers) {
			if (!this.activeProviders.has(p.name) || !p.systemPromptBlockKey) continue;
			try {
				tokens.push(`${p.name}=${p.systemPromptBlockKey()}`);
			} catch (err) {
				// Same isolation as composition: one provider's failure never breaks the prompt. A failed token is
				// its own key, so the block is composed again and the provider's block failure is logged there too.
				this.report(
					`Memory provider ${p.name} failed to give its system prompt block key: ${describeProviderError(err)}`,
				);
				tokens.push(`${p.name}!`);
			}
		}
		return JSON.stringify([MemoryManager.budgetKey(budget), tokens]);
	}

	/** The cached static block for a budget; composed on a miss, never announced to providers as installed. */
	public buildSystemPromptBlock(budget?: MemoryPromptBudget): string {
		const key = this.blockKey(budget);
		if (this.systemPromptBlockCache !== undefined && this.systemPromptBlockCache.key === key) {
			return this.systemPromptBlockCache.text;
		}
		const text = this._composeSystemPromptBlock(budget);
		this.systemPromptBlockCache = { key, text };
		return text;
	}

	/**
	 * The static block the system-prompt builder is about to install. Same cache as
	 * {@link buildSystemPromptBlock}, plus one thing a cached read must never do: tell each provider
	 * what the installed prefix renders (`onSystemPromptBlockFrozen`), so a provider measures later
	 * mutations against what the model actually sees. A read with another budget (the compact
	 * retrieval fallback) does not install a prompt and therefore never moves that snapshot.
	 */
	public freezeSystemPromptBlock(budget?: MemoryPromptBudget): string {
		const key = this.blockKey(budget);
		const text =
			this.systemPromptBlockCache !== undefined && this.systemPromptBlockCache.key === key
				? this.systemPromptBlockCache.text
				: this._composeSystemPromptBlock(budget);
		this.systemPromptBlockCache = { key, text };
		for (const p of this.providers) {
			if (!this.activeProviders.has(p.name) || !p.onSystemPromptBlockFrozen) continue;
			try {
				p.onSystemPromptBlockFrozen(text);
			} catch (err) {
				this.report(
					`Memory provider ${p.name} failed to observe the frozen system prompt block: ${describeProviderError(err)}`,
				);
			}
		}
		return text;
	}

	/**
	 * Compose the memory block freshly from the providers, BYPASSING the frozen cache used by the
	 * system prompt. Used by end-of-loop reflection so its confront-before-write sees the live memory
	 * (including writes made earlier in the same session) without churning the prefix-cache-stable
	 * system prompt block.
	 */
	public buildSystemPromptBlockFresh(
		budget?: MemoryPromptBudget,
		admittedProviders?: ReadonlySet<MemoryProvider>,
	): string {
		return this._composeSystemPromptBlock(budget, admittedProviders);
	}

	private _composeSystemPromptBlock(
		budget?: MemoryPromptBudget,
		admittedProviders?: ReadonlySet<MemoryProvider>,
	): string {
		const blocks: string[] = [];
		for (const p of this.providers) {
			if (
				!this.activeProviders.has(p.name) ||
				!p.systemPromptBlock ||
				(admittedProviders !== undefined && !admittedProviders.has(p))
			) {
				continue;
			}
			try {
				const block = p.systemPromptBlock(budget);
				if (block) {
					blocks.push(block);
				}
			} catch (err) {
				this.report(
					`Memory provider ${p.name} failed to generate system prompt block: ${describeProviderError(err)}`,
				);
			}
		}
		return blocks.join("\n\n");
	}

	public async prefetch(query: string, options: MemoryPrefetchOptions = {}): Promise<string> {
		const results: string[] = [];
		for (const p of this.providers) {
			if (
				!this.activeProviders.has(p.name) ||
				!p.prefetch ||
				(options.admittedProviders !== undefined && !options.admittedProviders.has(p))
			) {
				continue;
			}
			if (p.egress !== "local") {
				const policy = options.externalEgressPolicy ?? DEFAULT_EXTERNAL_MEMORY_EGRESS_POLICY;
				if (
					!policy.enabled ||
					!policy.allowExternalEgress ||
					!policy.allowQueryText ||
					query.length > policy.maxOutboundChars ||
					(policy.redactSecretLikeText && hasSecretLikeMemoryText(query))
				) {
					continue;
				}
			}
			const result = await this.invokeProvider(p, "prefetch", () => p.prefetch!(query));
			if (result.status === "ok" && result.value) {
				results.push(wrapUntrustedText(result.value, `memory:${p.name}`));
			}
		}
		return results.join("\n\n");
	}

	/** Whether this admitted generation has a provider whose turn hook can change prefetch state. */
	public hasActiveTurnSyncProvider(): boolean {
		return this.providers.some(
			(provider) => this.activeProviders.has(provider.name) && provider.syncTurn !== undefined,
		);
	}

	public async syncTurn(user: string, assistant: string): Promise<void> {
		if (this.ctx && !this.ctx.ownsMemoryWrites) {
			return; // Write-gated: a session that does not own the owner's memory writes nothing
		}

		for (const p of this.providers) {
			if (!this.activeProviders.has(p.name) || !p.syncTurn) {
				continue;
			}
			await this.invokeProvider(p, "syncTurn", () => p.syncTurn!(user, assistant));
		}
	}

	/** One insight per contributing provider, each a whole record for the caller to bound. */
	public async onPreCompress(): Promise<string[]> {
		const insights: string[] = [];
		for (const p of this.providers) {
			if (!this.activeProviders.has(p.name) || !p.onPreCompress) {
				continue;
			}
			const result = await this.invokeProvider(p, "onPreCompress", () => p.onPreCompress!());
			if (result.status === "ok" && result.value) {
				insights.push(result.value);
			}
		}
		return insights;
	}

	public async onSessionEnd(): Promise<void> {
		if (this.ctx && !this.ctx.ownsMemoryWrites) {
			return; // Write-gated: a session that does not own the owner's memory writes nothing
		}

		for (const p of this.providers) {
			if (!this.activeProviders.has(p.name) || !p.onSessionEnd) {
				continue;
			}
			await this.invokeProvider(p, "onSessionEnd", () => p.onSessionEnd!());
		}
	}

	public async shutdownAll(): Promise<void> {
		// Shutdown in reverse registration order
		const reversed = [...this.providers].reverse();
		for (const p of reversed) {
			if (!this.activeProviders.has(p.name)) {
				continue;
			}
			await this.invokeProvider(p, "shutdown", () => p.shutdown());
		}
		this.activeProviders.clear();
	}

	public getToolDefinitions(): ToolDefinition[] {
		const tools: ToolDefinition[] = [];
		for (const p of this.providers) {
			if (!this.activeProviders.has(p.name) || !p.getToolDefinitions) {
				continue;
			}
			try {
				tools.push(...p.getToolDefinitions());
			} catch (err) {
				this.report(`Failed to get tool definitions from provider ${p.name}: ${describeProviderError(err)}`);
			}
		}
		return tools;
	}

	public getContextMarkers(): string[] {
		const markers = new Set<string>();
		for (const p of this.providers) {
			if (!this.activeProviders.has(p.name) || !p.getContextMarkers) {
				continue;
			}
			try {
				const list = p.getContextMarkers() ?? [];
				for (const m of list) {
					markers.add(m);
				}
			} catch (err) {
				this.report(`Failed to get context markers from provider ${p.name}: ${describeProviderError(err)}`);
			}
		}
		return [...markers];
	}

	public reset(): void {
		this.providers.length = 0;
		this.activeProviders.clear();
		this.registeredToolNames.clear();
		this.systemPromptBlockCache = undefined;
		this.ctx = undefined;
		this.lifecycleDiagnostics.length = 0;
	}
}
