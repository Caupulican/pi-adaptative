/** Shared process policy for managed tool installation and offline-mode admission. */

import { isTruthyEnvFlag } from "../kernel/utils/environment-flags.ts";

export const MANAGED_TOOL_INSTALL_TIMEOUT_MS = 5 * 60_000;

export function isOfflineModeEnabled(): boolean {
	return isTruthyEnvFlag(process.env.PI_OFFLINE);
}
