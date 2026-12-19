/**
 * The bundled reducers, registered in precedence order. Import this module (not the individual
 * reducers) wherever reduction must be live: the bash and python tools and the census replay all
 * see the same registry.
 */
import { getAgentDir } from "../storage/runtime-config.ts";
import { diagnosticsOutputReducer } from "./diagnostics-output-reducer.ts";
import { jsonOutputReducer } from "./json-output-reducer.ts";
import {
	type OutputReductionToolOptions,
	type ReduceToolOutputOptions,
	registeredOutputReducers,
	registerOutputReducer,
} from "./output-reduction.ts";
import { BUNDLED_OUTPUT_RULES } from "./output-rules.bundled.ts";
import { type CompiledOutputRule, createRuleOutputReducer, loadOutputRules } from "./output-rules.ts";
import { searchOutputReducer } from "./search-output-reducer.ts";

const BUNDLED = [searchOutputReducer, diagnosticsOutputReducer, jsonOutputReducer];

export function outputReductionEnabled(options?: OutputReductionToolOptions): boolean {
	return options?.enabled !== false && process.env.PI_TOOL_FILTER_DISABLED !== "1";
}

export function loadToolOutputReducers(
	project: string | readonly CompiledOutputRule[],
	options?: OutputReductionToolOptions,
): ReduceToolOutputOptions {
	const rules = loadOutputRules({
		...(typeof project === "string" ? { cwd: project } : { projectRules: project }),
		agentDir: options?.agentDir ?? getAgentDir(),
		extraFiles: options?.rulesFiles,
		bundled: BUNDLED_OUTPUT_RULES,
	});
	return { extraReducers: [createRuleOutputReducer(rules)] };
}

/** Idempotent: a second call (hot reload, a second importer) changes nothing. */
export function ensureOutputReducersRegistered(): void {
	for (const reducer of BUNDLED) registerOutputReducer(reducer);
}

ensureOutputReducersRegistered();

export { registeredOutputReducers };
