/**
 * Offline evidence for the semantic reviewer. Compare executable syntax across source languages
 * and compare the order of distinctive operations even when control flow and local names differ.
 * Report families of sites, without embedding production code in the persisted report.
 */
import { sha256Hex, sha256Json } from "../packages/coding-agent/src/kernel/utils/sha256.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { informativePostingLimit } from "../packages/coding-agent/src/core/system-one/code-unit-arena.ts";
import { isScriptSource, parseSource } from "./lib/source-parser.mjs";

const MIN_SHAPE_NODES = 24;
const FUNCTIONS = new Set([
	"FunctionDeclaration",
	"FunctionExpression",
	"ArrowFunctionExpression",
	"ObjectMethod",
	"ClassMethod",
	"ClassPrivateMethod",
]);
const ERASED = new Set([
	"TSAsExpression",
	"TSSatisfiesExpression",
	"TSNonNullExpression",
	"TSTypeAssertion",
	"TSInstantiationExpression",
]);
const METADATA = new Set([
	"loc",
	"start",
	"end",
	"extra",
	"typeParameters",
	"typeArguments",
	"typeAnnotation",
	"returnType",
	"implements",
	"comments",
]);

function children(node, visit) {
	for (const key of Object.keys(node)) {
		if (METADATA.has(key)) continue;
		const child = node[key];
		if (Array.isArray(child)) {
			for (const item of child) if (item?.type) visit(item, key);
		} else if (child?.type) visit(child, key);
	}
}

function label(node) {
	return node?.name ?? node?.id?.name ?? node?.value;
}

function unwrap(node) {
	while (node && ERASED.has(node.type)) node = node.expression;
	return node;
}

function operation(callee, aliases) {
	callee = unwrap(callee);
	if (callee.type === "Identifier") return aliases.get(callee.name) ?? callee.name;
	if (callee.property && (!callee.computed || callee.property.type === "StringLiteral")) return label(callee.property);
	return undefined;
}

// Propagate declaration context only into binding positions. Defaults and computed keys are reads.
function declaresChild(parent, field, pattern) {
	if (field === "params" || field === "id" || field === "param") return true;
	if (!pattern) return false;
	switch (parent.type) {
		case "AssignmentPattern":
			return field === "left";
		case "ObjectPattern":
			return field === "properties";
		case "ObjectProperty":
			return field === "value";
		case "ArrayPattern":
			return field === "elements";
		case "RestElement":
			return field === "argument";
		case "TSParameterProperty":
			return field === "parameter";
		default:
			return false;
	}
}

// Fingerprint executable fields only. Keep the position of each use of an identifier and
// the operator, branch and property involved. Diagnostic prose can differ across layers.
function describe(fn, aliases, site, sitesByRule) {
	const scopes = [new Map()];
	const declared = new Set();
	let serial = 0;
	function binding(name, declaration) {
		const local = scopes.at(-1);
		if (declaration && !local.has(name)) local.set(name, serial++);
		if (declaration) declared.add(local.get(name));
		for (let i = scopes.length - 1; i >= 0; i--) {
			if (scopes[i].has(name)) return scopes[i].get(name);
		}
		scopes[0].set(name, serial++);
		return scopes[0].get(name);
	}
	// A module constant contributes shape only. Its methods are indexed as functions by the normal walk.
	const declaration = fn.type === "VariableDeclarator";
	let nested = 0;
	let hasRecord = false;
	const shape = [fn.async, fn.generator ?? false];
	const calls = [];
	const blocks = new Map();
	const receivers = new Map();
	const statics = new Map();
	const protocols = [];
	function recordSite(node, steps) {
		const { line, column } = node.loc.start;
		group(sitesByRule, JSON.stringify(steps), {
			site: { ...site, line, column: column + 1, end: node.loc.end.line },
			start: node.start, end: node.end,
		});
	}
	// Keep guards from splitting a receiver's workflow. Two instances of one class
	// have independent histories, even if they happen to use the same method names.
	function recordCall(node, parent) {
		const call = operation(node.callee, aliases);
		if (!call) return;
		calls.push(call);
		// A function may rebuild the same payload on several exits. Keep each call site,
		// including variant fields in its source, without indexing it as another function.
		const [payload] = node.arguments;
		if (node.callee.type === "Identifier" && payload?.type === "ObjectExpression" &&
			aliases.has(node.callee.name) && !declared.has(binding(node.callee.name, false))) {
			const fields = [];
			for (const property of payload.properties) {
				if (property.type !== "ObjectProperty" || property.computed) {
					fields.length = 0;
					break;
				}
				if (property.key.type === "Identifier" && property.value.type === "Identifier")
					fields.push(property.key.name);
			}
			if (new Set(fields).size >= 4) recordSite(node, [`call ${call}`, ...fields.sort()]);
		}
		if (node.type === "NewExpression") {
			if (node.callee.type !== "Identifier" || !/^[A-Z]/.test(call)) return;
			const id = binding(node.callee.name, false);
			if (declared.has(id)) return;
			const steps = [...(statics.get(id)?.slice(-2) ?? []), `new ${call}`];
			protocols.push(steps);
			const key = parent.type === "VariableDeclarator" && parent.id.type === "Identifier"
				? binding(parent.id.name, false) : node;
			receivers.set(key, { owner: call, steps });
			return;
		}
		const target = node.callee.object;
		if (!target) return;
		const key = target.type === "Identifier" ? binding(target.name, false) : target;
		const instance = receivers.get(key);
		if (instance) {
			instance.steps.push(`${instance.owner}#${call}`);
		} else if (target.type === "Identifier" && !declared.has(key)) {
			const owner = aliases.get(target.name) ?? target.name;
			if (!/^[A-Z]/.test(owner)) return;
			if (!statics.has(key)) {
				statics.set(key, []);
				protocols.push(statics.get(key));
			}
			statics.get(key).push(`${owner}.${call}`);
		}
	}
	function forgetReceiver(target) {
		target = unwrap(target);
		if (target.type === "Identifier") receivers.delete(binding(target.name, false));
		else children(target, (child, key) => {
			if (declaresChild(target, key, true)) forgetReceiver(child);
		});
	}
	// Compound guards can repeat a rule with reordered checks and opposite polarity.
	// Keep evidence local to one logical expression and one bound value. These are
	// review candidates, so normalization never claims the surrounding effects agree.
	function recordGuard(node) {
		const subjects = new Map();
		function factsFor(subject) {
			if (subject?.type !== "Identifier") return;
			const id = binding(subject.name, false);
			if (!subjects.has(id)) subjects.set(id, { literal: false, predicates: new Set(), operations: new Set() });
			return subjects.get(id);
		}
		function add(subject, step, operationName, literal = false) {
			const facts = factsFor(subject);
			if (!facts) return;
			facts.literal ||= literal;
			facts.predicates.add(JSON.stringify(step));
			if (operationName) facts.operations.add(operationName);
		}
		function argument(value) {
			value = unwrap(value);
			if (value.type === "StringLiteral" || value.type === "NumericLiteral" || value.type === "BooleanLiteral")
				return [value.type, value.value];
			if (value.type === "TemplateLiteral") {
				const parts = value.expressions.map(argument);
				if (parts.every(Boolean)) return ["template", value.quasis.map(part => part.value.cooked), parts];
			}
			if (value.type === "Identifier") return ["name", aliases.get(value.name) ?? value.name];
			if (value.type === "MemberExpression" && !value.computed && value.property.name === "sep")
				return ["name", "sep"];
			return undefined;
		}
		function collect(value) {
			value = unwrap(value);
			if (value.type === "Identifier") factsFor(value).truth = true;
			else if (value.type === "LogicalExpression" && value.operator !== "??") {
				collect(value.left);
				collect(value.right);
			} else if (value.type === "UnaryExpression" && value.operator === "!") collect(value.argument);
			else if (value.type === "BinaryExpression" && ["===", "!==", "==", "!="].includes(value.operator)) {
				for (const [subject, literal] of [[value.left, value.right], [value.right, value.left]]) {
					if (literal.type === "NullLiteral" && subject.type === "Identifier")
						factsFor(subject).truth = true;
					if (literal.type === "StringLiteral" && literal.value === "object" &&
						subject.type === "UnaryExpression" && subject.operator === "typeof" && subject.argument.type === "Identifier")
						factsFor(subject.argument).object = true;
					if (literal.type === "StringLiteral" && literal.value.length)
						add(subject, `compare ${value.operator.length === 3 ? "strict" : "loose"} ${JSON.stringify(literal.value)}`, undefined, true);
				}
			} else if (value.type === "CallExpression") {
				const callee = unwrap(value.callee);
				const receiver = callee.type === "MemberExpression" ? unwrap(callee.object) : undefined;
				const input = value.arguments.length === 1 ? unwrap(value.arguments[0]) : undefined;
				const subject = input?.type === "Identifier" ? input : receiver;
				const name = operation(callee, aliases);
				if (subject?.type !== "Identifier" || !name) return;
				const args = subject === receiver ? value.arguments.map(argument) : [];
				if (args.every(Boolean)) add(subject, [name, args], name, args.some(([type, text]) => type === "StringLiteral" && text.length));
			}
		}
		collect(node);
		for (const { literal, predicates, operations, object, truth } of subjects.values()) {
			// Small object predicates fall below the structural threshold. Within
			// typeof object, truthiness and a null check test the same boundary.
			if (object && (truth || operations.has("Boolean")) && (node === expression || operations.has("isArray")))
				recordSite(node, ["object guard", operations.has("isArray") ? "array check" : "null check"]);
			if (!literal || operations.size < 2) continue;
			// Compare literal arguments exactly without publishing them in the report.
			const key = sha256Json([...predicates].sort());
			recordSite(node, ["compound guard", ...[...operations].sort(), key]);
		}
	}
	let nodes = 0;
	function visit(node, field, parent, pattern = false) {
		node = unwrap(node);
		if (node.type.startsWith("TS") && node.type !== "TSParameterProperty") return;
		const closure = FUNCTIONS.has(node.type) || node.type === "ClassExpression" || node.type === "ClassDeclaration";
		if (fn.type === "Region" && closure) return;
		nodes++;
		if (node.type === "ObjectExpression" && node.properties.length) hasRecord = true;
		shape.push(field, node.type);
		if (node.type === "Identifier") {
			if ((field === "key" || field === "property") && !parent.computed) {
				shape.push(node.name);
			} else {
				shape.push(binding(node.name, pattern));
			}
		} else if (node.type === "StringLiteral" || node.type === "TemplateElement") {
			const text = node.value.cooked ?? node.value;
			shape.push(typeof text === "string" && /\s/u.test(text) ? "prose" : text);
		} else {
			shape.push(
				node.operator,
				node.kind,
				node.optional ?? false,
				node.computed ?? false,
				node.prefix,
				node.delegate,
				node.await,
				node.async,
				node.generator,
				typeof node.value === "object" ? undefined : node.value,
				node.pattern,
				node.flags,
			);
		}
		// Nested functions and classes own their effects. Their syntax still belongs to the enclosing body.
		const firstCall = calls.length;
		const scope = closure || node.type === "BlockStatement" || node.type === "StaticBlock" || node.type === "CatchClause";
		if (scope) scopes.push(new Map());
		if (closure) nested++;
		// Treat a scale factor times a collection length the same in either spelling.
		// Never reorder calls, computed reads, or other effectful operands.
		const product = node.type === "BinaryExpression" && node.operator === "*" &&
			node.left.type === "MemberExpression" && !node.left.computed && node.left.object.type === "Identifier" &&
			node.left.property.name === "length" && node.right.type === "Identifier";
		children(product ? { left: node.right, right: node.left } : node, (child, key) => {
			if (!nested && key === "body" && (node.type === "ForOfStatement" || node.type === "ForInStatement"))
				forgetReceiver(node.left);
			visit(child, key, node, declaresChild(node, key, pattern));
		});
		if (closure) nested--;
		if (scope) scopes.pop();
		shape.push(")");
		if (nested || declaration) return;
		if (((node.type === "BlockStatement" && node !== fn.body) || node.type === "SwitchCase") &&
			calls.length - firstCall >= 3) {
			const steps = calls.slice(firstCall);
			if (new Set(steps).size >= 3) group(blocks, JSON.stringify(steps), node);
		}
		if (node.type === "LogicalExpression" && node.operator !== "??" && (parent?.type !== "LogicalExpression" || parent.operator === "??")) recordGuard(node);
		if (node.type === "AssignmentExpression") forgetReceiver(node.left);
		if (node.type === "UpdateExpression") forgetReceiver(node.argument);
		if (node.type === "CallExpression" || node.type === "OptionalCallExpression" || node.type === "NewExpression")
			recordCall(node, parent);
	}
	let expression;
	if (declaration) {
		visit(fn, "declaration");
		// Large primitive lists and small records are not implementation candidates.
		if (!hasRecord || nodes < MIN_SHAPE_NODES) return;
	} else {
		for (const param of fn.params) visit(param, "param", fn, true);
		// A concise arrow and a method returning the same expression have the same executable body.
		// Count the implicit block and return too, so normalization never lowers prior coverage.
		const block = fn.body.type === "BlockStatement";
		const statement = block && fn.body.body.length === 1 && !fn.body.directives?.length ? fn.body.body[0] : undefined;
		expression = unwrap(block ? (statement?.type === "ReturnStatement" ? statement.argument : undefined) : fn.body);
		if (expression) nodes += 2;
		visit(expression || fn.body, "body", fn);
	}
	// Ordinary triples use the function as their site. Keep repeated branch exits
	// within a single owner visible too, with their own ranges for review.
	for (const [key, copies] of blocks) {
		if (copies.size < 2) continue;
		const steps = ["branch", ...JSON.parse(key)];
		for (const block of copies) recordSite(block, steps);
	}
	const compositeKey = expression?.type === "TemplateLiteral" && expression.expressions.length >= 2;
	// In a small formatter the separator and fixed text are its behavior. Keep those fragments
	// exact without weakening the prose-independent comparison for existing larger bodies.
	if (compositeKey && nodes < MIN_SHAPE_NODES && calls.length < 3) shape.push(expression.quasis.map((part) => part.value.cooked));
	// Short type-dependent projections can encode the same policy under many different names.
	// Preserve the tested constructor and fallback operation because both affect the result.
	const test = expression?.type === "ConditionalExpression" && expression.test;
	const projection = test?.operator === "instanceof" && test.right.type === "Identifier";
	if (projection && nodes < MIN_SHAPE_NODES) shape.push(test.right.name, calls);
	return { nodes, calls, protocols, shortShape: compositeKey || projection, shape: sha256Json(shape) };
}

function inspectFile(path, source, sitesByRule, structures, regions) {
	const { program } = parseSource(path, source);
	const aliases = new Map();
	const units = [];
	function index(node, name, target = units) {
		const { line, column } = node.loc.start;
		const site = { path, name, line, column: column + 1, end: node.loc.end.line };
		const description = describe(node, aliases, site, sitesByRule);
		if (!description) return;
		const unit = { site, ...description, start: node.start, end: node.end };
		if (node.type === "VariableDeclarator") group(structures, unit.shape, unit);
		else target.push(unit);
	}
	for (const statement of program.body) {
		if (statement.type === "ImportDeclaration") {
			for (const spec of statement.specifiers) if (spec.imported) aliases.set(spec.local.name, label(spec.imported));
		}
		const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
		if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
		for (const variable of declaration.declarations) {
			if (variable.id.type !== "Identifier") continue;
			const init = unwrap(variable.init);
			if (init?.type === "ArrayExpression" || init?.type === "ObjectExpression") index(variable, variable.id.name);
		}
	}
	// Module initialization and class static blocks have no enclosing function.
	// Bound each region by its executable statements, leaving the function index intact.
	function region(body, name) {
		if (!body.length) return;
		const first = body[0], last = body.at(-1);
		const block = { type: "BlockStatement", body, start: first.start, end: last.end,
			loc: { start: first.loc.start, end: last.loc.end } };
		index({ ...block, type: "Region", params: [], body: block }, name, regions);
	}
	const statements = program.body.filter(node => {
		if (node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration") node = node.declaration;
		return node && !node.type.startsWith("TS") && !FUNCTIONS.has(node.type) &&
			!["ImportDeclaration", "ExportAllDeclaration", "ClassDeclaration", "ClassExpression"].includes(node.type);
	});
	region(statements, "<module>");
	function walk(node, parent) {
		if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
			const fields = node.body.body;
			// Computed keys run before any static initializer. Instance fields run later on construction.
			const keys = fields.filter(field => field.computed).map(field => field.key);
			if (node.superClass) keys.unshift(node.superClass);
			region(keys, "<class>");
			region(fields.flatMap(field => field.type === "StaticBlock" ? [field] :
				field.static && field.value ? [field.value] : []), "<static>");
			region(fields.filter(field => !field.static && field.value).map(field => field.value), "<instance>");
		}
		if (FUNCTIONS.has(node.type) && node.body) {
			const name =
				label(node.id) ??
				label(node.key) ??
				label(parent.id) ??
				label(parent.key) ??
				`<anonymous@${node.loc.start.column}>`;
			index(node, name);
		}
		children(node, (child) => walk(child, node));
	}
	walk(program);
	return units;
}

function group(groups, key, unit) {
	if (!groups.has(key)) groups.set(key, new Set());
	groups.get(key).add(unit);
}

/** Source bodies are materialized only for the explicitly requested model scan. */
export function scanImplementations(root, candidates, { retainSource = false } = {}) {
	const sources = new Map();
	const sitesByRule = new Map();
	const structures = new Map();
	const units = [];
	const textualOnly = [];
	const regions = [];
	let parsed = 0;
	for (const { path, sha256 } of candidates) {
		if (!isScriptSource(path)) {
			textualOnly.push(path);
			continue;
		}
		try {
			const bytes = readFileSync(join(root, path));
			if (sha256 && sha256 !== sha256Hex(bytes)) throw new Error("Source changed since discovery");
			const source = bytes.toString("utf8");
			const parsedUnits = inspectFile(path, source, sitesByRule, structures, regions);
			if (retainSource) sources.set(path, { source, parsedUnits });
			units.push(...parsedUnits);
			parsed++;
		} catch (error) {
			throw new Error(`Cannot analyze ${path}: ${error.message}`, { cause: error });
		}
	}
	if (parsed === 0 || parsed + textualOnly.length !== candidates.length)
		throw new Error("Incomplete implementation scan coverage");
	const frequency = new Map();
	for (const unit of units) {
		// For short call chains require the same operations in order. A bare series of
		// unrelated calls is otherwise indistinguishable after identifier normalization.
		if (unit.nodes >= MIN_SHAPE_NODES || (unit.shortShape && unit.calls.length < 3)) group(structures, unit.shape, unit);
		else if (unit.calls.length >= 3) group(structures, JSON.stringify([unit.shape, unit.calls]), unit);
		for (const call of new Set(unit.calls)) frequency.set(call, (frequency.get(call) ?? 0) + 1);
	}
	const workflows = new Map();
	// Ignore ubiquitous library operations. Distinctive ordered triples survive changes to guards,
	// error handling, temporary variables, receiver names and imported aliases.
	const ceiling = informativePostingLimit(units.length);
	// Module initialization can supply a missing second occurrence. Preserve the
	// original function-only triples even when that introduces an intervening step.
	const regional = new Map();
	for (const region of regions)
		for (const call of new Set(region.calls)) regional.set(call, (regional.get(call) ?? 0) + 1);
	for (const unit of [...units, ...regions]) {
		const distinctive = unit.calls.filter((call) => frequency.get(call) > 1 && frequency.get(call) <= ceiling);
		const combined = unit.calls.filter(call => {
			const count = (frequency.get(call) ?? 0) + (regional.get(call) ?? 0);
			return count > 1 && count <= ceiling;
		});
		const chains = [distinctive, ...unit.protocols];
		if (combined.length !== distinctive.length || combined.some((call, i) => call !== distinctive[i])) chains.splice(1, 0, combined);
		for (const calls of chains) {
			for (let i = 2; i < calls.length; i++) {
				const first = calls[i - 2], middle = calls[i - 1], last = calls[i];
				if (first !== middle && first !== last && middle !== last) group(workflows, JSON.stringify([first, middle, last]), unit);
			}
		}
	}
	// Group overlapping triples with the same owners into a single piece of review evidence.
	const families = new Map();
	const order = new Map(candidates.map(({ path }, i) => [path, i]));
	for (const [kind, groups] of [
		["implementation", structures],
		["workflow", workflows],
		["workflow", sitesByRule],
	]) {
		for (const [key, matches] of groups) {
			if (matches.size < 2) continue;
			// Workflow effects have one owner. A module can span independent functions and
			// class initializers, so source containment applies only to syntax and local rules.
			const ordered = [...matches].sort((a, b) =>
				(groups === sitesByRule ? a.site.path.localeCompare(b.site.path) : order.get(a.site.path) - order.get(b.site.path)) ||
				a.start - b.start || b.end - a.end);
			const members = groups === workflows ? ordered : ordered.filter((unit, i, list) => {
				const next = list[i + 1];
				return !next || next.site.path !== unit.site.path || next.start < unit.start || next.end > unit.end;
			});
			if (members.length < 2) continue;
			const id = JSON.stringify(members.map((unit) => [unit.site.path, unit.start]));
			if (!families.has(id)) families.set(id, { kind, members, sequences: [] });
			if (kind === "workflow") families.get(id).sequences.push(JSON.parse(key));
		}
	}
	const findings = [];
	const additionalPairs = [];
	const compared = new Map();
	function body(unit) {
		const { start, end, site } = unit;
		return { ...site, start, end, code: sources.get(site.path).source.slice(start, end) };
	}
	for (const { kind, members, sequences } of families.values()) {
		const sites = members.map((unit) => unit.site);
		const crossFile = sites.some((site) => site.path !== sites[0].path);
		findings.push({ kind, crossFile, sequences, sites });
		if (retainSource) {
			// A different first member must never hide a duplicate among the remaining sites.
			const bodies = members.map(body);
			for (let i = 0; i < members.length - 1; i++) {
				if (!compared.has(members[i])) compared.set(members[i], new Set());
				const seen = compared.get(members[i]);
				for (let j = i + 1; j < members.length; j++) {
					if (seen.has(members[j])) continue;
					if (additionalPairs.length >= 100_000)
						throw new Error("Over 100,000 structural pairs. Review the offline families before requesting model judgment.");
					seen.add(members[j]);
					additionalPairs.push({ unit: bodies[i], candidate: bodies[j] });
				}
			}
		}
	}
	findings.sort(
		(a, b) =>
			Number(b.crossFile) - Number(a.crossFile) ||
			b.sequences.length - a.sequences.length ||
			b.sites.length - a.sites.length,
	);
	const report = { parsed, textualOnly, regions: regions.length, units: units.length, informativePostingLimit: ceiling, findings };
	if (!retainSource) return { report };
	return {
		report,
		additionalPairs,
		paths: [...sources.keys()],
		locate(path, text) {
			const file = sources.get(path);
			if (!file || file.source !== text) throw new Error(`Source changed during duplicate review: ${path}`);
			return file.parsedUnits.map(body);
		},
	};
}
