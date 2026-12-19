import {
	SessionReplacementCallbackError,
	SessionReplacementRuntimeError,
} from "../../core/orchestration/session-switch-failures.ts";
import { MissingSessionCwdError } from "../../core/session-cwd.ts";

export type NonFatalSessionReplacementDisposition = "previous_restored" | "replacement_committed";

/** Single TUI policy for failures that still leave one valid, rebound session active. */
export function handleNonFatalSessionReplacementError(
	host: Pick<SessionReplacementHost, "renderCurrentSessionState" | "showError">,
	error: unknown,
): NonFatalSessionReplacementDisposition | undefined {
	const disposition =
		error instanceof SessionReplacementCallbackError
			? "replacement_committed"
			: error instanceof SessionReplacementRuntimeError && error.recovered
				? "previous_restored"
				: undefined;
	if (!disposition) return undefined;
	host.renderCurrentSessionState();
	host.showError(error instanceof Error ? error.message : String(error));
	return disposition;
}

export interface SessionReplacementHost {
	loadingAnimation: { stop(): void } | undefined;
	readonly statusContainer: { clear(): void };
	renderCurrentSessionState(): void;
	showError(message: string): void;
	showStatus(message: string): void;
	promptForMissingSessionCwd(error: MissingSessionCwdError): Promise<string | undefined>;
	handleFatalRuntimeError(prefix: string, error: unknown): Promise<never>;
}

/** Only the original replacement may retry with a new directory. Never replay after a commit. */
export async function replaceSession(
	host: SessionReplacementHost,
	request: {
		replace(cwdOverride?: string): Promise<{ cancelled: boolean }>;
		committed(cwdOverride?: string): void | Promise<void>;
		failed: string;
		cwdCancelled?: string;
	},
): Promise<{ cancelled: boolean }> {
	host.loadingAnimation?.stop();
	host.loadingAnimation = undefined;
	host.statusContainer.clear();
	let cwdOverride: string | undefined;
	for (;;) {
		let committed = false;
		try {
			const result = await request.replace(cwdOverride);
			if (result.cancelled) return result;
			committed = true;
			host.renderCurrentSessionState();
			await request.committed(cwdOverride);
			return result;
		} catch (error) {
			const disposition = handleNonFatalSessionReplacementError(host, error);
			if (disposition) return { cancelled: disposition === "previous_restored" };
			if (committed || cwdOverride || !request.cwdCancelled || !(error instanceof MissingSessionCwdError))
				return host.handleFatalRuntimeError(request.failed, error);
			cwdOverride = await host.promptForMissingSessionCwd(error);
			if (!cwdOverride) {
				host.showStatus(request.cwdCancelled);
				return { cancelled: true };
			}
		}
	}
}
