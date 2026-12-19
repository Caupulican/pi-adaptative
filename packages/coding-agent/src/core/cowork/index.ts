/**
 * Barrel exports for the live cowork engine (review state, Unix-socket bridge, lazygit overlay,
 * and managed window lifecycle).
 */

export type {
	CoworkAutoMode,
	CoworkBlockRecord,
	CoworkReviewSnapshot,
	CoworkReviewStatePort,
	CoworkSettings,
	CoworkVerdictEvent,
	CoworkVerdictKind,
	CoworkVerdictOutcome,
	CoworkWindowLayout,
	ManagedWindowBackendKind,
	ManagedWindowHandle,
	ManagedWindowKind,
	ManagedWindowSpec,
} from "../../kernel/cowork-contracts.ts";
export {
	COWORK_SOCKET_ENV,
	COWORK_TOKEN_ENV,
	COWORK_WINDOW_ID_ENV,
	CoworkBridge,
	type CoworkBridgeOptions,
	type CoworkBridgeReply,
	coworkSocketPath,
	MAX_COWORK_PAYLOAD_BYTES,
	parseCoworkVerdictArgs,
	runCoworkVerdictCommand,
	type SendCoworkVerdictInput,
	sendCoworkVerdict,
} from "./bridge.ts";
export {
	type BuildLazygitArgsInput,
	buildLazygitArgs,
	computeFileDiffHash,
	computeFileDiffHashSync,
	defaultLazygitUserConfigPath,
	type LazygitOverlayOptions,
	shSingleQuote,
	writeLazygitOverlay,
	yamlQuote,
} from "./lazygit-overlay.ts";
export { ManagedWindowManager, type ManagedWindowManagerOptions } from "./managed-window-manager.ts";
export { CoworkReviewState, normalizeCoworkRelPath } from "./review-state.ts";
export { SessionCoworkBinding, type SessionCoworkBindingDeps } from "./session-binding.ts";
