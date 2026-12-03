/** Bounded pure codecs and digests for Code Mode scripts. */
import { createHash } from "node:crypto";
import { createTwoFilesPatch, diffLines } from "diff";
import { parseDocument, stringify, visit } from "yaml";
import { boundedJson } from "./bounded-json.ts";
import { type BuiltinsBudget, createNullObject, makeHostFn } from "./builtins-methods.ts";
import { CodeModeLimitError, CodeModeRuntimeError } from "./limits.ts";
import { scriptString } from "./native-bounds.ts";

const MAX_CODEC_BYTES = 8 * 1024;
const DIFF_OPTIONS = { timeout: 50, maxEditLength: 512 };

function codecText(value: unknown, budget: BuiltinsBudget): string {
	const input = budget.trackString(scriptString(value, budget));
	const bytes = Buffer.byteLength(input);
	if (bytes > MAX_CODEC_BYTES) throw new CodeModeLimitError("Codec input exceeds 8 KiB");
	budget.trackWork(bytes + 1);
	return input;
}

export function installCodecBuiltins(
	globals: Record<string, unknown>,
	budget: BuiltinsBudget,
	sanitize: (value: unknown, budget: BuiltinsBudget) => unknown,
): void {
	const yaml = createNullObject();
	yaml.parse = makeHostFn("parse", (_self, args) => {
		const doc = parseDocument(codecText(args[0], budget), {
			schema: "core",
			resolveKnownTags: false,
			merge: false,
			uniqueKeys: true,
			strict: true,
		});
		if (doc.errors.length || doc.warnings.length) throw new CodeModeRuntimeError("Invalid or unsupported YAML");
		visit(doc, {
			Scalar: (_key, node) => {
				budget.trackWork(1);
				if (typeof node.value === "number" && !Number.isFinite(node.value))
					throw new CodeModeRuntimeError("YAML requires finite numbers");
			},
		});
		return sanitize(doc.toJS({ maxAliasCount: 0 }), budget);
	});
	yaml.stringify = makeHostFn("stringify", (_self, args) => {
		const packed = boundedJson(args[0], {
			maxBytes: MAX_CODEC_BYTES,
			maxNodes: 512,
			trackWork: (count) => budget.trackWork(count),
		});
		if (packed === undefined) return undefined;
		const data = sanitize(JSON.parse(packed), budget);
		return budget.trackString(stringify(data, { aliasDuplicateObjects: false }));
	});
	globals.YAML = Object.freeze(yaml);
	const diff = createNullObject();
	diff.lines = makeHostFn("lines", (_self, args) => {
		const changes = diffLines(codecText(args[0], budget), codecText(args[1], budget), DIFF_OPTIONS);
		if (!changes) throw new CodeModeLimitError("Line diff exceeded its work limit");
		return sanitize(changes, budget);
	});
	diff.patch = makeHostFn("patch", (_self, args) => {
		const patch = createTwoFilesPatch(
			"before",
			"after",
			codecText(args[0], budget),
			codecText(args[1], budget),
			"",
			"",
			DIFF_OPTIONS,
		);
		if (patch === undefined) throw new CodeModeLimitError("Unified diff exceeded its work limit");
		return budget.trackString(patch);
	});
	globals.diff = Object.freeze(diff);
	globals.sha256 = makeHostFn("sha256", (_self, args) => {
		const value = budget.trackString(scriptString(args[0], budget));
		budget.trackWork(Buffer.byteLength(value) + 1);
		return budget.trackString(createHash("sha256").update(value).digest("hex"));
	});
}
