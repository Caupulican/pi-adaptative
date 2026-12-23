/** Bounded pure codecs and digests for Code Mode scripts. */

import { createTwoFilesPatch, diffLines } from "diff";
import { parseDocument, stringify, visit } from "yaml";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { boundedJson } from "./bounded-json.ts";
import { type BuiltinsBudget, createNullObject, makeHostFn } from "./builtins-methods.ts";
import { CodeModeLimitError, CodeModeRuntimeError } from "./limits.ts";
import { scriptString } from "./native-bounds.ts";

const MAX_CODEC_BYTES = 8 * 1024;
const MAX_BASE64_BYTES = 512 * 1024;
const MAX_BASE64_ENCODED_CHARS = Math.ceil(MAX_BASE64_BYTES / 3) * 4;
const BASE64_BODY_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const DIFF_OPTIONS = { timeout: 50, maxEditLength: 512 };

function codecText(value: unknown, budget: BuiltinsBudget, kind: "codec" | "digest" = "codec"): string {
	const input = budget.trackString(scriptString(value, budget));
	const bytes = Buffer.byteLength(input);
	if (kind === "codec" && bytes > MAX_CODEC_BYTES) throw new CodeModeLimitError("Codec input exceeds 8 KiB");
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
	globals.sha256 = makeHostFn("sha256", (_self, args) =>
		budget.trackString(sha256Hex(codecText(args[0], budget, "digest"))),
	);
	globals.shQuote = makeHostFn("shQuote", (_self, args) => {
		const input = codecText(args[0], budget, "digest");
		return budget.trackString(`'${input.replace(/'/g, "'\\''")}'`);
	});
	globals.btoa = makeHostFn("btoa", (_self, args) => {
		const input = budget.trackString(scriptString(args[0], budget));
		if (input.length > MAX_BASE64_BYTES) throw new CodeModeLimitError("btoa input exceeds 512 KiB");
		budget.trackWork(input.length + 1);
		for (let i = 0; i < input.length; i++) {
			if (input.charCodeAt(i) > 0xff) {
				throw new CodeModeRuntimeError(
					"btoa accepts Latin-1 (byte) strings only; encode Unicode with encodeURIComponent first.",
				);
			}
		}
		return budget.trackString(Buffer.from(input, "latin1").toString("base64"));
	});
	globals.atob = makeHostFn("atob", (_self, args) => {
		const raw = budget.trackString(scriptString(args[0], budget));
		budget.trackWork(raw.length + 1);
		const cleaned = raw.replace(/[\t\n\f\r ]+/g, "");
		if (cleaned.length > MAX_BASE64_ENCODED_CHARS) throw new CodeModeLimitError("atob input exceeds 512 KiB");
		if (
			cleaned.length % 4 === 1 ||
			!BASE64_BODY_RE.test(cleaned) ||
			(cleaned.endsWith("=") && cleaned.length % 4 !== 0)
		) {
			throw new CodeModeRuntimeError("Invalid base64 string for atob");
		}
		const decoded = Buffer.from(cleaned, "base64");
		if (decoded.length > MAX_BASE64_BYTES) throw new CodeModeLimitError("atob output exceeds 512 KiB");
		budget.trackWork(decoded.length + 1);
		return budget.trackString(decoded.toString("latin1"));
	});
}
