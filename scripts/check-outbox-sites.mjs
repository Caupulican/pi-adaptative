#!/usr/bin/env node
/**
 * Outbox call-site ratchet: every call of a pinned outward transport in the coding-agent source is declared in
 * scripts/outbox-sites.json by its file, transport token and enclosing function. Parsed via `@babel/parser` AST
 * (`scripts/lib/source-parser.mjs`) with intra-file lexical alias tracking so destructured or rebound references
 * to watched transport methods (e.g. `const { deliverParentInput } = deps; deliverParentInput(...)` or
 * `const f = this._durableCustomMessageTurns.deliverParentInput; f(...)`) are still caught. An undeclared call fails,
 * and a declared function that no longer makes the call fails too, so the list pins the present set. Each entry also
 * pins how many calls its function may make (`count`). A declared site without a `reason` is an adopter of
 * kernel/outbox.ts: its function must run `claimThenEffect(` with a literal object whose `effect:` callback holds
 * every one of those calls (`effectCount` equals `count`). A declared site with a `reason` is an exception stating
 * why its record comes before its effect.
 *
 *   node scripts/check-outbox-sites.mjs                  check (exit 1 on any failure)
 *   node scripts/check-outbox-sites.mjs --list           print every resolved call site
 *   node scripts/check-outbox-sites.mjs --root <dir>     scan an alternate repo root (used by tests)
 */
import { join, resolve } from "node:path";
import { repoRoot as defaultRepoRoot } from "./lib/cli-flags.mjs";
import { readText, repoRelative, walkTypeScriptFiles } from "./lib/ratchet-files.mjs";
import { parseSource } from "./lib/source-parser.mjs";

function parseRootArg() {
	const idx = process.argv.indexOf("--root");
	if (idx === -1) return defaultRepoRoot;
	const value = process.argv[idx + 1];
	if (!value || value.startsWith("--")) {
		console.error("check-outbox-sites: --root requires a directory path");
		process.exit(1);
	}
	return resolve(value);
}

const root = parseRootArg();
const scopeDirectory = join(root, "packages/coding-agent/src");
const sitesPath = join(root, "scripts/outbox-sites.json");
const adopterCall = "claimThenEffect(";

/**
 * The transport tokens: each is a call. `provider.send(` is the channel transport every owner push, control reply and
 * reply part goes through; `deliverParentInput(` is the parent-input port a note, host event or routine result uses.
 */
const TRANSPORT_TOKENS = [
	"sendReplyParts(",
	"deps.deliver(",
	"appendOutwardDraftReleased(",
	"options.notify(",
	"provider.send(",
	"this.deps.deliverParentInput(",
	"deps.deliverParentInput(",
	"this._durableCustomMessageTurns.deliverParentInput(",
];

const TRANSPORT_BY_CHAIN = new Map(TRANSPORT_TOKENS.map((token) => [token.slice(0, -1), token]));
const BARE_TRANSPORTS = new Set([...TRANSPORT_BY_CHAIN.keys()].filter((chain) => !chain.includes(".")));
const WATCHED_PREFIXES = new Set();
for (const chain of TRANSPORT_BY_CHAIN.keys()) {
	const parts = chain.split(".");
	for (let i = 1; i < parts.length; i++) WATCHED_PREFIXES.add(parts.slice(0, i).join("."));
}

const OUTBOX_MINT_FILE = "packages/coding-agent/src/kernel/outbox.ts";
const OUTBOX_CAST_MARKERS = ["OutboxClaim", "OUTBOX_CLAIM_BRAND"];
const TRANSPORT_PREFILTERS = [...TRANSPORT_BY_CHAIN.keys()].map((chain) =>
	chain.split(".").filter((part) => part !== "this"),
);
const IGNORED_AST_KEYS = new Set([
	"loc",
	"start",
	"end",
	"extra",
	"leadingComments",
	"trailingComments",
	"innerComments",
	"comments",
	"tokens",
	"range",
]);

function unwrapExpr(node) {
	let current = node;
	while (current) {
		if (
			current.type === "ParenthesizedExpression" ||
			current.type === "TSAsExpression" ||
			current.type === "TSNonNullExpression" ||
			current.type === "TSTypeAssertion" ||
			current.type === "TSSatisfiesExpression"
		) {
			current = current.expression;
			continue;
		}
		break;
	}
	return current;
}

function propNameOf(node, computed) {
	if (!node) return undefined;
	if (!computed && node.type === "Identifier") return node.name;
	if (!computed && node.type === "PrivateName" && node.id?.type === "Identifier") return `#${node.id.name}`;
	if (node.type === "StringLiteral") return node.value;
	return undefined;
}

function typeMentionsName(typeNode, name) {
	if (!typeNode || typeof typeNode !== "object") return false;
	if (typeNode.type === "TSTypeReference" && typeNode.typeName) {
		const target = typeNode.typeName;
		if (target.type === "Identifier" && target.name === name) return true;
		if (target.type === "TSQualifiedName" && target.right?.name === name) return true;
	}
	for (const [key, value] of Object.entries(typeNode)) {
		if (IGNORED_AST_KEYS.has(key) || !value) continue;
		if (Array.isArray(value)) {
			if (value.some((item) => item && typeof item.type === "string" && typeMentionsName(item, name))) return true;
		} else if (typeof value.type === "string" && typeMentionsName(value, name)) {
			return true;
		}
	}
	return false;
}

function lookupChainToken(chain) {
	if (!chain) return undefined;
	const exact = TRANSPORT_BY_CHAIN.get(chain);
	if (exact) return exact;
	if (chain.startsWith("this.")) return TRANSPORT_BY_CHAIN.get(chain.slice(5));
	return undefined;
}

function isTrackedChain(chain) {
	if (!chain) return false;
	if (TRANSPORT_BY_CHAIN.has(chain) || WATCHED_PREFIXES.has(chain)) return true;
	if (chain.startsWith("this.")) {
		const stripped = chain.slice(5);
		return TRANSPORT_BY_CHAIN.has(stripped) || WATCHED_PREFIXES.has(stripped);
	}
	return false;
}

function lookupBinding(scope, name) {
	for (let frame = scope; frame; frame = frame.parent) {
		if (frame.bindings.has(name)) return frame.bindings.get(name);
	}
	return undefined;
}

function findOwningScope(scope, name) {
	for (let frame = scope; frame; frame = frame.parent) {
		if (frame.bindings.has(name)) return frame;
	}
	return scope;
}

function resolveChain(rawNode, scope) {
	const node = unwrapExpr(rawNode);
	if (!node) return undefined;
	if (node.type === "ThisExpression") return "this";
	if (node.type === "Identifier") {
		const bound = lookupBinding(scope, node.name);
		if (typeof bound === "string") return bound;
		return node.name;
	}
	if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
		const prop = propNameOf(node.property, node.computed);
		if (!prop) return undefined;
		const base = resolveChain(node.object, scope);
		if (!base) return undefined;
		return `${base}.${prop}`;
	}
	return undefined;
}

function resolveTransportToken(rawNode, scope) {
	const node = unwrapExpr(rawNode);
	if (!node) return undefined;
	if (node.type === "Identifier") {
		const bound = lookupBinding(scope, node.name);
		if (typeof bound === "string") return lookupChainToken(bound);
		if (bound === null) return undefined;
		return BARE_TRANSPORTS.has(node.name) ? TRANSPORT_BY_CHAIN.get(node.name) : undefined;
	}
	return lookupChainToken(resolveChain(node, scope));
}

function collectPatternNames(pattern, out) {
	if (!pattern) return;
	if (pattern.type === "Identifier") out.push(pattern.name);
	else if (pattern.type === "AssignmentPattern") collectPatternNames(pattern.left, out);
	else if (pattern.type === "RestElement") collectPatternNames(pattern.argument, out);
	else if (pattern.type === "ArrayPattern") {
		for (const el of pattern.elements) collectPatternNames(el, out);
	} else if (pattern.type === "ObjectPattern") {
		for (const prop of pattern.properties) {
			if (prop.type === "RestElement") collectPatternNames(prop.argument, out);
			else if (prop.type === "ObjectProperty") collectPatternNames(prop.value, out);
		}
	}
}

function bindPatternFromChain(pattern, chain, scope) {
	if (!pattern) return;
	if (pattern.type === "Identifier") {
		scope.bindings.set(pattern.name, isTrackedChain(chain) ? chain : null);
	} else if (pattern.type === "AssignmentPattern") {
		bindPatternFromChain(pattern.left, chain, scope);
	} else if (pattern.type === "RestElement") {
		const names = [];
		collectPatternNames(pattern.argument, names);
		for (const name of names) scope.bindings.set(name, null);
	} else if (pattern.type === "ArrayPattern") {
		const names = [];
		collectPatternNames(pattern, names);
		for (const name of names) scope.bindings.set(name, null);
	} else if (pattern.type === "ObjectPattern") {
		for (const prop of pattern.properties) {
			if (prop.type === "RestElement") {
				const names = [];
				collectPatternNames(prop.argument, names);
				for (const name of names) scope.bindings.set(name, null);
				continue;
			}
			const key = propNameOf(prop.key, prop.computed);
			const nextChain = chain && key ? `${chain}.${key}` : undefined;
			bindPatternFromChain(prop.value, nextChain, scope);
		}
	}
}

function isFunctionValue(node) {
	const unwrapped = unwrapExpr(node);
	return unwrapped?.type === "ArrowFunctionExpression" || unwrapped?.type === "FunctionExpression";
}

function isMemberCallable(node) {
	return node.type === "ClassMethod" || node.type === "ClassPrivateMethod";
}

function isClaimThenEffectCall(node) {
	if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return false;
	const callee = unwrapExpr(node.callee);
	return callee?.type === "Identifier" && callee.name === "claimThenEffect";
}

function findEffectCallbacks(rootNode) {
	if (!rootNode) return [];
	const callbacks = [];
	let unresolvable = false;
	const visit = (node) => {
		if (!node || typeof node !== "object" || unresolvable) return;
		if (isClaimThenEffectCall(node)) {
			const arg = unwrapExpr(node.arguments?.[0]);
			if (!arg || arg.type !== "ObjectExpression") {
				unresolvable = true;
				return;
			}
			const effectProps = arg.properties.filter((prop) => {
				if (prop.type !== "ObjectProperty" && prop.type !== "ObjectMethod") return false;
				return propNameOf(prop.key, prop.computed) === "effect";
			});
			if (effectProps.length !== 1 || effectProps[0].type !== "ObjectProperty" || effectProps[0].shorthand) {
				unresolvable = true;
				return;
			}
			callbacks.push({ start: effectProps[0].value.start, end: effectProps[0].value.end });
		}
		for (const [key, value] of Object.entries(node)) {
			if (IGNORED_AST_KEYS.has(key) || !value) continue;
			if (Array.isArray(value)) {
				for (const item of value) {
					if (item && typeof item.type === "string") visit(item);
				}
			} else if (typeof value.type === "string") {
				visit(value);
			}
		}
	};
	visit(rootNode);
	return unresolvable ? undefined : callbacks;
}

const callbackCache = new Map();
function callbacksOf(site) {
	if (!site.enclosingNode) return [];
	const cacheKey = `${site.file}\u0000${site.enclosingNode.start}\u0000${site.enclosingNode.end}`;
	if (!callbackCache.has(cacheKey)) {
		callbackCache.set(cacheKey, findEffectCallbacks(site.enclosingNode));
	}
	return callbackCache.get(cacheKey);
}

const isInside = (site, callbacks) =>
	callbacks.some((span) => site.calleeStart >= span.start && site.calleeStart < span.end);

function scanFile(file, raw, hasOutboxMarker, hasTransport, failures, resolved) {
	const ast = parseSource(file, raw);
	const rootScope = { parent: null, bindings: new Map() };

	const walkChildren = (node, scope, enclosing, isTopLevel = false) => {
		for (const [key, value] of Object.entries(node)) {
			if (IGNORED_AST_KEYS.has(key) || !value) continue;
			if (key === "typeAnnotation" || key === "typeParameters" || key === "returnType" || key === "superTypeParameters")
				continue;
			if (Array.isArray(value)) {
				for (const item of value) {
					if (item && typeof item.type === "string") walk(item, scope, enclosing, isTopLevel);
				}
			} else if (typeof value.type === "string") {
				walk(value, scope, enclosing, isTopLevel);
			}
		}
	};

	const walkParams = (params, scope, enclosing) => {
		for (const param of params ?? []) {
			const target = param.type === "TSParameterProperty" ? param.parameter : param;
			const names = [];
			collectPatternNames(target, names);
			for (const name of names) scope.bindings.set(name, null);
			walk(param, scope, enclosing, false);
		}
	};

	const walk = (node, scope, enclosing, isTopLevel = false) => {
		if (!node || typeof node !== "object") return;

		if (hasOutboxMarker) {
			if (
				(node.type === "TSAsExpression" || node.type === "TSTypeAssertion") &&
				typeMentionsName(node.typeAnnotation, "OutboxClaim")
			) {
				failures.push(
					`${file}:${node.loc.start.line}: OutboxClaim capability tokens may only be minted inside ${OUTBOX_MINT_FILE}; route through claimThenEffect().`,
				);
			} else if (node.type === "Identifier" && node.name === "OUTBOX_CLAIM_BRAND") {
				failures.push(
					`${file}:${node.loc.start.line}: OutboxClaim capability tokens may only be minted inside ${OUTBOX_MINT_FILE}; route through claimThenEffect().`,
				);
			}
		}

		if (node.type === "Program") {
			for (const stmt of node.body) walk(stmt, scope, enclosing, true);
			return;
		}
		if (node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration") {
			if (node.declaration) walk(node.declaration, scope, enclosing, isTopLevel);
			return;
		}
		if (node.type === "BlockStatement") {
			const blockScope = { parent: scope, bindings: new Map() };
			for (const stmt of node.body) walk(stmt, blockScope, enclosing, false);
			return;
		}
		if (node.type === "VariableDeclaration") {
			for (const decl of node.declarations) {
				const nextEnclosing =
					isTopLevel && !enclosing && decl.id?.type === "Identifier" && isFunctionValue(decl.init)
						? { name: decl.id.name, node: unwrapExpr(decl.init) }
						: enclosing;
				if (decl.init) walk(decl.init, scope, nextEnclosing, false);
				const initChain = decl.init ? resolveChain(decl.init, scope) : undefined;
				bindPatternFromChain(decl.id, initChain, scope);
			}
			return;
		}
		if (node.type === "AssignmentExpression" && node.operator === "=" && node.left?.type === "Identifier") {
			walk(node.right, scope, enclosing, false);
			const rhsChain = resolveChain(node.right, scope);
			const owner = findOwningScope(scope, node.left.name);
			owner.bindings.set(node.left.name, isTrackedChain(rhsChain) ? rhsChain : null);
			return;
		}
		const walkScopedFn = (nextEnclosing) => {
			const fnScope = { parent: scope, bindings: new Map() };
			walkParams(node.params, fnScope, nextEnclosing);
			if (node.body) walk(node.body, fnScope, nextEnclosing, false);
		};
		if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
			const fnName = node.type === "FunctionDeclaration" ? node.id?.name : undefined;
			walkScopedFn(!enclosing && isTopLevel && fnName ? { name: fnName, node } : enclosing);
			return;
		}
		if (isMemberCallable(node) || node.type === "ObjectMethod") {
			const keyName = propNameOf(node.key, node.computed);
			if (node.computed) walk(node.key, scope, enclosing, false);
			walkScopedFn(!enclosing && keyName ? { name: keyName, node } : enclosing);
			return;
		}
		if (node.type === "ClassProperty" || node.type === "ClassPrivateProperty") {
			const keyName = propNameOf(node.key, node.computed);
			const nextEnclosing = !enclosing && keyName && isFunctionValue(node.value) ? { name: keyName, node: node.value } : enclosing;
			if (node.computed) walk(node.key, scope, enclosing, false);
			if (node.value) walk(node.value, scope, nextEnclosing, false);
			return;
		}
		if (node.type === "CatchClause") {
			const catchScope = { parent: scope, bindings: new Map() };
			if (node.param) {
				const names = [];
				collectPatternNames(node.param, names);
				for (const name of names) catchScope.bindings.set(name, null);
			}
			walk(node.body, catchScope, enclosing, false);
			return;
		}
		if (node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement") {
			const loopScope = { parent: scope, bindings: new Map() };
			walkChildren(node, loopScope, enclosing, false);
			return;
		}
		if (hasTransport && (node.type === "CallExpression" || node.type === "OptionalCallExpression")) {
			const token = resolveTransportToken(node.callee, scope);
			if (token) {
				const calleeStart = node.callee.loc?.start ?? node.loc.start;
				resolved.push({
					file,
					line: calleeStart.line,
					transport: token,
					enclosing: enclosing?.name ?? "<module>",
					enclosingNode: enclosing?.node ?? null,
					calleeStart: node.callee.start,
				});
			}
		}

		walkChildren(node, scope, enclosing, false);
	};

	walk(ast.program, rootScope, null, true);
}

const key = (file, transport, enclosing) => `${file}\u0000${transport}\u0000${enclosing}`;

const failures = [];
const declared = new Map();
const sitesDocument = JSON.parse(readText(sitesPath));
for (const [index, site] of sitesDocument.sites.entries()) {
	const where = `scripts/outbox-sites.json sites[${index}]`;
	if (typeof site.file !== "string" || site.file.length === 0) failures.push(`${where}: file must be a path string`);
	if (!TRANSPORT_TOKENS.includes(site.transport))
		failures.push(`${where}: transport "${site.transport}" is not a known token`);
	if (
		!Array.isArray(site.enclosing) ||
		site.enclosing.length === 0 ||
		site.enclosing.some((name) => typeof name !== "string")
	)
		failures.push(`${where}: enclosing must be a non-empty list of function names`);
	if (site.reason !== undefined && (typeof site.reason !== "string" || site.reason.trim().length === 0))
		failures.push(`${where}: reason, when present, must be a non-empty string`);
	if (!Number.isInteger(site.count) || site.count < 1)
		failures.push(
			`${where}: count must be a positive integer, the number of ${site.transport} calls its function may contain`,
		);
	if (site.reason === undefined) {
		if (!Number.isInteger(site.effectCount) || site.effectCount !== site.count)
			failures.push(
				`${where}: an adopter needs effectCount equal to count: every call of an adopter sits inside its ${adopterCall} effect callback`,
			);
	} else if (site.effectCount !== undefined)
		failures.push(`${where}: effectCount applies to adopters only; an exception has no effect callback`);
	if (typeof site.file !== "string" || !Array.isArray(site.enclosing)) continue;
	for (const name of site.enclosing) {
		const entryKey = key(site.file, site.transport, name);
		if (declared.has(entryKey)) failures.push(`${where}: ${site.transport} in ${name} is declared twice`);
		declared.set(entryKey, {
			adopter: site.reason === undefined,
			reason: site.reason,
			where,
			count: site.count,
			effectCount: site.effectCount,
		});
	}
}

const resolved = [];
const filesScanned = walkTypeScriptFiles(scopeDirectory);
for (const path of filesScanned) {
	const file = repoRelative(root, path);
	const raw = readText(path);
	const hasOutboxMarker = file !== OUTBOX_MINT_FILE && OUTBOX_CAST_MARKERS.some((marker) => raw.includes(marker));
	const hasTransport = TRANSPORT_PREFILTERS.some((parts) => parts.every((part) => raw.includes(part)));
	if (!hasOutboxMarker && !hasTransport) continue;
	scanFile(file, raw, hasOutboxMarker, hasTransport, failures, resolved);
}

/** Per entry: the calls found, how many sit in the effect callback, and the lines they are on. */
const tally = new Map();
for (const site of resolved) {
	const entryKey = key(site.file, site.transport, site.enclosing);
	const entry = declared.get(entryKey);
	if (!entry) {
		failures.push(
			`${site.file}:${site.line}: ${site.transport.replace(/\($/, "")} is called in ${site.enclosing} and is not declared in scripts/outbox-sites.json. Route it through kernel/outbox.ts, or declare it with the reason its record comes before the effect.`,
		);
		continue;
	}
	const counted = tally.get(entryKey) ?? { total: 0, inEffect: 0, lines: [], unresolved: false };
	tally.set(entryKey, counted);
	counted.total++;
	counted.lines.push(site.line);
	if (!entry.adopter) continue;
	const callbacks = callbacksOf(site);
	if (callbacks === undefined) {
		counted.unresolved = true;
		failures.push(
			`${site.file}:${site.line}: ${site.enclosing} is declared as an adopter of kernel/outbox.ts, but its ${adopterCall} effect callback cannot be resolved; the effect must be the \`effect:\` member of a literal object.`,
		);
	} else if (callbacks.length === 0) {
		counted.unresolved = true;
		failures.push(
			`${site.file}:${site.line}: ${site.enclosing} is declared as an adopter of kernel/outbox.ts but does not run ${adopterCall}`,
		);
	} else if (isInside(site, callbacks)) counted.inEffect++;
}
for (const [entryKey, entry] of declared) {
	const [file, transport, enclosing] = entryKey.split("\u0000");
	const name = transport.replace(/\($/, "");
	const counted = tally.get(entryKey);
	if (!counted) {
		failures.push(`scripts/outbox-sites.json: ${name} in ${enclosing} (${file}) has no call; remove it.`);
		continue;
	}
	const subject = `${entry.where}: ${name} in ${enclosing} (${file})`;
	if (counted.total !== entry.count)
		failures.push(
			`${subject}: found ${counted.total} call(s), at line(s) ${counted.lines.join(", ")}; expected count ${entry.count}. Set count to the calls the function may contain.`,
		);
	if (entry.adopter && !counted.unresolved && counted.inEffect !== entry.effectCount)
		failures.push(
			`${subject}: found ${counted.inEffect} call(s) inside its ${adopterCall} effect callback; expected effectCount ${entry.effectCount}.`,
		);
}

if (process.argv.includes("--list")) {
	for (const site of resolved) {
		const entry = declared.get(key(site.file, site.transport, site.enclosing));
		let kind = entry ? `exception: ${entry.reason}` : "UNDECLARED";
		if (entry?.adopter) {
			const callbacks = callbacksOf(site);
			const placement =
				callbacks === undefined ? "effect unresolved" : isInside(site, callbacks) ? "inside effect" : "outside effect";
			kind = `adopter, ${placement}`;
		}
		console.log(`${site.file}:${site.line}  ${site.transport.replace(/\($/, "")} in ${site.enclosing}  [${kind}]`);
	}
}

if (failures.length > 0) {
	console.error("check-outbox-sites: the outward call-site ratchet failed:");
	for (const failure of failures) console.error(`  ${failure}`);
	process.exit(1);
}
const adopters = [...declared.values()].filter((entry) => entry.adopter).length;
console.log(
	`check-outbox-sites: ${resolved.length} outward call site(s) found in ${filesScanned.length} scanned file(s), all declared; ${adopters} adopt kernel/outbox.ts, ${declared.size - adopters} are declared exceptions.`,
);
