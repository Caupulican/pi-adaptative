/**
 * Layer 3 port inverting L4/L3 session lifecycle dependencies on L5 `core/tools/bash-execution-controller.ts`
 * and `core/tools/shell-execution-session.ts`.
 * Registered by L5 `core/tools/shell-execution-session.ts` and L6 `core/sdk.ts`.
 */

import type { Agent } from "../../kernel/index.ts";
import type { SessionManager } from "../../kernel/node.ts";
import type { BashOperations, BashResult } from "../../kernel/tool-contracts/bash-schema.ts";
import type { ManagedToolResolver } from "../../utils/tools-manager.ts";
import type { SessionCommandEnvironment } from "../autonomy/session-command-environment.ts";
import type { ResolvedEdgeSettings } from "../settings/settings-schema.ts";
import type { ShellSettingsSource } from "../settings/tool-runtime-settings.ts";

/** The settings a bash execution controller reads, declared by the port itself. */
export interface BashExecutionControllerSettingsSource extends ShellSettingsSource {
	getEdgeSettings(): ResolvedEdgeSettings;
	getExposeSessionEnvironment(): boolean;
}

export interface BashExecutionControllerDeps {
	getAgent(): Agent;
	getSessionManager(): SessionManager;
	getSettingsManager(): BashExecutionControllerSettingsSource;
	/** Whether the agent is currently streaming — defers appending a bash result if so. */
	isStreaming(): boolean;
	/** Per-agent persistent shell session key — user `!` commands share the agent's shell state. */
	getShellSessionKey?(): string;
	shellEnvironment: SessionCommandEnvironment["shellEnvironment"];
	/** The host's configured shell backend, shared with model-facing tools and worker lanes. */
	getShellOperations?(): BashOperations | undefined;
	/** Exact-value redaction applied before owner shell results enter model/session history. */
	redactSensitiveText?(text: string): string;
}

export interface BashExecutionOptions {
	excludeFromContext?: boolean;
	operations?: BashOperations;
	/** Injectable target platform for tests and embedded runtimes. */
	platform?: NodeJS.Platform;
	/** Wall-clock timeout in seconds; non-positive values use the bounded default. */
	timeout?: number;
	/** Route complex/state-mutating Bash constructs to the Python engine on Windows. Default: true. */
	pythonEngine?: boolean;
	/** Injectable managed-tool resolver for local shell preparation. */
	managedToolResolver?: ManagedToolResolver;
}

export interface BashExecutionPort {
	readonly isBashRunning: boolean;
	readonly hasPendingBashMessages: boolean;
	prewarmShell(platform?: NodeJS.Platform): Promise<void>;
	executeBash(command: string, onChunk?: (chunk: string) => void, options?: BashExecutionOptions): Promise<BashResult>;
	recordBashResult(command: string, result: BashResult, options?: BashExecutionOptions): void;
	abortBash(): void;
	flushPendingBashMessages(): void;
}

export type BashExecutionControllerFactory = (deps: BashExecutionControllerDeps) => BashExecutionPort;

let registeredBashControllerFactory: BashExecutionControllerFactory | undefined;

export function registerBashExecutionControllerFactory(factory: BashExecutionControllerFactory): void {
	registeredBashControllerFactory = factory;
}

export function createBashExecutionController(deps: BashExecutionControllerDeps): BashExecutionPort {
	if (!registeredBashControllerFactory) {
		throw new Error(
			"BashExecutionControllerFactory is not registered. Import core/sdk.ts or call registerBashExecutionControllerFactory() from composition bootstrap.",
		);
	}
	return registeredBashControllerFactory(deps);
}

export interface ShellSessionDisposerPort {
	disposeShellExecutionSession(sessionKey: string): void;
	disposeShellExecutionSessionAndWait(sessionKey: string, timeoutMs?: number): Promise<void>;
}

let registeredShellSessionDisposer: ShellSessionDisposerPort | undefined;

export function registerShellSessionDisposerPort(port: ShellSessionDisposerPort): void {
	registeredShellSessionDisposer = port;
}

function requireShellSessionDisposer(): ShellSessionDisposerPort {
	if (!registeredShellSessionDisposer) {
		throw new Error(
			"ShellSessionDisposerPort is not registered. Import core/tools/shell-execution-session.ts or core/sdk.ts from composition bootstrap.",
		);
	}
	return registeredShellSessionDisposer;
}

export function disposeShellExecutionSession(sessionKey: string): void {
	requireShellSessionDisposer().disposeShellExecutionSession(sessionKey);
}

export function disposeShellExecutionSessionAndWait(sessionKey: string, timeoutMs?: number): Promise<void> {
	return requireShellSessionDisposer().disposeShellExecutionSessionAndWait(sessionKey, timeoutMs);
}
