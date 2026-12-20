/**
 * What a session's System One runs on beyond its settings, and the controller a session builds from it. A session keeps
 * the choices it was built with (on or off as it resolved them, the provider it was told to use, the transport its
 * requests take); a session it hosts (a bot's) follows them as they are at each use, so it runs System One exactly as
 * its host does, its evidence in its own bundle as every session's.
 */

import { createAbortError } from "@caupulican/pi-ai/abort-signals";
import { sleepAbortable } from "../../kernel/reliability/retry.ts";
import { SystemOneReviewer, type SystemOneReviewerDeps } from "../review/typesafe-reviewer.ts";
import { createCredentialTextRedactor } from "../secrets/credential-manager.ts";
import type { TimerSource } from "../util/timer-port.ts";
import { type SystemOneAccessResolver, type SystemOneProviderChoice, systemOneAccessFromSession } from "./access.ts";
import { SystemOneJevAdapter } from "./adapter.ts";
import { readGitHead } from "./candidate-snapshot.ts";
import { createSystemOneConfig } from "./config.ts";
import { SystemOneController, type SystemOneControllerDeps } from "./controller.ts";
import { ExecutionStore } from "./execution-state.ts";

/** A session's System One choices, as it resolved them when it was built. */
export interface SystemOneSessionSource {
	/** On or off as the session resolved it (an explicit choice, its settings, a missing key); its settings still turn it off. */
	readonly enabled: boolean;
	/** The provider the session was told to use, in place of the one its settings name. */
	readonly provider?: SystemOneProviderChoice;
	/** The transport System One's requests take; unset is the global fetch. */
	readonly fetch?: typeof fetch;
	readonly retrySleep?: SystemOneReviewerDeps["retrySleep"];
}

/** What a hosted session (a bot's) follows of its host's System One: all of it. */
export type SystemOneHostSource = SystemOneSessionSource;

/**
 * The source of a session built with these options: the one resolution of its provider and transport, which its
 * controller, its `systemone` tool and its workers all read. A hosted session's source reads its host's at each use
 * (`systemOneHost`), so its on/off, provider and transport are the host's now, never a copy; any other session's on/off
 * is `enabled` as the session resolves it.
 */
export function systemOneSourceOf(
	options: {
		systemOneHost?: SystemOneHostSource;
		systemOneProvider?: SystemOneProviderChoice;
		systemOneFetch?: typeof fetch;
		timers?: TimerSource;
	},
	enabled: () => boolean,
): SystemOneSessionSource {
	if (options.systemOneHost) return options.systemOneHost;
	const retryTimers = options.timers?.port("system-one-retry");
	return {
		retrySleep: retryTimers
			? (ms, signal) => sleepAbortable(ms, signal, retryTimers, () => createAbortError())
			: undefined,
		get enabled() {
			return enabled();
		},
		...(options.systemOneProvider ? { provider: options.systemOneProvider } : {}),
		...(options.systemOneFetch ? { fetch: options.systemOneFetch } : {}),
	};
}

/**
 * What a reviewer over the session's own access and transport is built from: the provider the session was told to use
 * (read at each review) else its settings' choice, its keys, and its transport. The session's `systemone` tool and every
 * worker it delegates to review through these, so a worker follows the root's provider pin; one provider's key only
 * ever goes to that provider, and a provider switch in settings applies to the next review unless the session names one.
 */
export function sessionSystemOneReviewerDeps(input: {
	readonly settings: Parameters<typeof systemOneAccessFromSession>[0];
	readonly credentials: Parameters<typeof systemOneAccessFromSession>[1];
	readonly source: SystemOneSessionSource | undefined;
	readonly credentialBoundary: SystemOneReviewerDeps["credentialBoundary"];
	readonly usage?: SystemOneReviewerDeps["usage"];
}): SystemOneReviewerDeps {
	return {
		access: systemOneAccessFromSession(input.settings, input.credentials, () => input.source?.provider),
		fetch: input.source?.fetch,
		retrySleep: input.source?.retrySleep,
		credentialBoundary: input.credentialBoundary,
		usage: input.usage,
	};
}

/** The session's `systemone` tool reviewer, over {@link sessionSystemOneReviewerDeps}. */
export function sessionSystemOneReviewer(input: Parameters<typeof sessionSystemOneReviewerDeps>[0]): SystemOneReviewer {
	return new SystemOneReviewer(sessionSystemOneReviewerDeps(input));
}

interface SystemOneAdapterInput {
	readonly retrySleep?: SystemOneReviewerDeps["retrySleep"];
	readonly access: SystemOneAccessResolver & { keys(): Promise<string[]> };
	readonly registry: { getKnownCredentialValues(): readonly string[] };
	readonly boundary?: () => SystemOneReviewerDeps["credentialBoundary"];
	readonly fetch?: typeof fetch;
	readonly usage?: SystemOneReviewerDeps["usage"];
}

/** The live session boundary becomes available after creation. Standalone reviews always use the registry. */
export function createSystemOneAdapter({
	access,
	registry,
	boundary,
	fetch,
	usage,
	retrySleep,
}: SystemOneAdapterInput) {
	const registryRedactor = (extra: readonly string[] = []) =>
		createCredentialTextRedactor([...registry.getKnownCredentialValues(), ...extra]);
	const reviewer = new SystemOneReviewer({
		access,
		fetch,
		retrySleep,
		usage,
		credentialBoundary: {
			getSensitiveValues: async () => {
				const current = boundary?.();
				return current ? ((await current.getSensitiveValues?.()) ?? []) : registry.getKnownCredentialValues();
			},
			createSensitiveTextRedactor: (extra = []) =>
				boundary?.()?.createSensitiveTextRedactor?.(extra) ?? registryRedactor(extra),
			redactSensitiveText: (text, extra = []) =>
				boundary?.()?.redactSensitiveText(text, extra) ?? registryRedactor(extra)(text),
		},
	});
	const adapter = new SystemOneJevAdapter(reviewer, createSystemOneConfig({ enabled: true }), {
		access,
		getUserKeys: () => access.keys(),
		sleep: retrySleep,
	});
	return { adapter, reviewer };
}

/**
 * The session's System One controller, once its access resolved a key: one reviewer over that access and transport, the
 * engine adapter, and the execution store of this session's run at the repository's current revision.
 */
export async function createSessionSystemOneController(
	input: SystemOneAdapterInput & {
		readonly usage: SystemOneReviewerDeps["usage"];
		readonly cwd: string;
		readonly runId: string;
		readonly hookCoordinator?: SystemOneControllerDeps["hookCoordinator"];
		readonly getSystemOneFlags?: SystemOneControllerDeps["getSystemOneFlags"];
	},
): Promise<SystemOneController> {
	const { access, cwd } = input;
	const { adapter } = createSystemOneAdapter(input);
	const baselineRevision = readGitHead(cwd) || "unknown";
	const store = new ExecutionStore({
		run_id: input.runId,
		objective: { request: "", normalized_goal: "", acceptance_criteria: [], constraints: [] },
		repo: { root: cwd, baseline_revision: baselineRevision, current_revision: baselineRevision },
	});
	return new SystemOneController({
		store,
		adapter,
		userKeys: await access.keys(),
		hookCoordinator: input.hookCoordinator,
		getSystemOneFlags: input.getSystemOneFlags,
	});
}
