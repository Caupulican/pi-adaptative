import { EDGE_CLASSES as RAW_EDGE_CLASSES } from "./edge-policy.ts";

export * from "./authority-envelope.ts";

/** Frozen copy of EDGE_CLASSES so callers cannot mutate the policy class list through this barrel. */
export const EDGE_CLASSES: typeof RAW_EDGE_CLASSES = Object.freeze([
	...RAW_EDGE_CLASSES,
]) as unknown as typeof RAW_EDGE_CLASSES;

// Explicit named exports omit mutable collection `GH_READ_ONLY`.
export {
	type BuildToolkitScriptOperationOptions,
	boundedActionLine,
	buildToolkitScriptOperation,
	type ClassifyEdgeInput,
	type ClassifyEdgeOptions,
	classifyAllEdgeOperations,
	classifyOutwardEdgeOperations,
	classifyYoloBoundary,
	collectEdgeGrants,
	commandBasename,
	deriveToolkitScriptScopeKey,
	describedOperation,
	EDGE_CONFIRMATION_REQUIRED,
	EDGE_GRANT_CUSTOM_TYPE,
	EDGE_REVOKE_CUSTOM_TYPE,
	type EdgeClass,
	type EdgeCondition,
	type EdgeGrantRecord,
	type EdgeGrantSource,
	type EdgeGrantSourceEntry,
	type EdgeGrantView,
	type EdgeOperation,
	type EdgeRevokeRecord,
	edgeBlockReason,
	edgeClassDescriptions,
	edgeGrantGuidance,
	extractToolShellArgvs,
	githubOperands,
	gitInvocation,
	grantableEdgeClasses,
	isEdgeClass,
	isEdgeOperationGranted,
	isPackagePublication,
	operationClasses,
	ownerOnlyToolCallReason,
	type ParsedEdgeScope,
	type ProtectedWritePaths,
	parseEdgeScope,
	remoteOwnerTypedOnlyOperation,
	remoteOwnerTypedOnlyReason,
	remoteOwnerUnclassifiedAction,
	resolveToolkitScriptScope,
	shellInvocations,
	type ToolkitScriptIdentity,
	type ToolkitScriptScopeInput,
	thirdPartyEdgeRefusal,
	thirdPartyReleaseLine,
	type YoloBoundaryDecision,
	type YoloBoundaryInput,
} from "./edge-policy.ts";
export * from "./execution-charter.ts";
export * from "./human-edge.ts";
export * from "./repo-tier-policy.ts";
