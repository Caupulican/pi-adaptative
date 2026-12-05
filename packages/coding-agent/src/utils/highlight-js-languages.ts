// GENERATED. Do not hand-edit.
// Static grammar factories and aliases from the installed highlight.js registration order.
// Regenerate: node scripts/generate-highlight-languages.mjs

import { createRequire } from "node:module";
import type { LanguageFn } from "highlight.js";

declare const require: ((id: string) => unknown) | undefined;

const nodeRequire = createRequire(import.meta.url);
const loadedLanguages: Record<string, LanguageFn> = Object.create(null);

function normalizeLanguageModule(mod: unknown): LanguageFn {
	return ((mod as { default?: LanguageFn }).default ?? mod) as LanguageFn;
}

// Canonical names precede aliases; registration order determines alias collisions.
const languageLoaders: Record<string, () => unknown> = {
	"1c": () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/1c")
			: nodeRequire("highlight.js/lib/languages/1c"),
	abnf: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/abnf")
			: nodeRequire("highlight.js/lib/languages/abnf"),
	accesslog: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/accesslog")
			: nodeRequire("highlight.js/lib/languages/accesslog"),
	actionscript: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/actionscript")
			: nodeRequire("highlight.js/lib/languages/actionscript"),
	ada: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/ada")
			: nodeRequire("highlight.js/lib/languages/ada"),
	angelscript: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/angelscript")
			: nodeRequire("highlight.js/lib/languages/angelscript"),
	apache: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/apache")
			: nodeRequire("highlight.js/lib/languages/apache"),
	applescript: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/applescript")
			: nodeRequire("highlight.js/lib/languages/applescript"),
	arcade: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/arcade")
			: nodeRequire("highlight.js/lib/languages/arcade"),
	arduino: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/arduino")
			: nodeRequire("highlight.js/lib/languages/arduino"),
	armasm: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/armasm")
			: nodeRequire("highlight.js/lib/languages/armasm"),
	xml: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/xml")
			: nodeRequire("highlight.js/lib/languages/xml"),
	asciidoc: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/asciidoc")
			: nodeRequire("highlight.js/lib/languages/asciidoc"),
	aspectj: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/aspectj")
			: nodeRequire("highlight.js/lib/languages/aspectj"),
	autohotkey: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/autohotkey")
			: nodeRequire("highlight.js/lib/languages/autohotkey"),
	autoit: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/autoit")
			: nodeRequire("highlight.js/lib/languages/autoit"),
	avrasm: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/avrasm")
			: nodeRequire("highlight.js/lib/languages/avrasm"),
	awk: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/awk")
			: nodeRequire("highlight.js/lib/languages/awk"),
	axapta: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/axapta")
			: nodeRequire("highlight.js/lib/languages/axapta"),
	bash: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/bash")
			: nodeRequire("highlight.js/lib/languages/bash"),
	basic: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/basic")
			: nodeRequire("highlight.js/lib/languages/basic"),
	bnf: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/bnf")
			: nodeRequire("highlight.js/lib/languages/bnf"),
	brainfuck: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/brainfuck")
			: nodeRequire("highlight.js/lib/languages/brainfuck"),
	c: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/c")
			: nodeRequire("highlight.js/lib/languages/c"),
	cal: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/cal")
			: nodeRequire("highlight.js/lib/languages/cal"),
	capnproto: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/capnproto")
			: nodeRequire("highlight.js/lib/languages/capnproto"),
	ceylon: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/ceylon")
			: nodeRequire("highlight.js/lib/languages/ceylon"),
	clean: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/clean")
			: nodeRequire("highlight.js/lib/languages/clean"),
	clojure: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/clojure")
			: nodeRequire("highlight.js/lib/languages/clojure"),
	"clojure-repl": () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/clojure-repl")
			: nodeRequire("highlight.js/lib/languages/clojure-repl"),
	cmake: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/cmake")
			: nodeRequire("highlight.js/lib/languages/cmake"),
	coffeescript: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/coffeescript")
			: nodeRequire("highlight.js/lib/languages/coffeescript"),
	coq: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/coq")
			: nodeRequire("highlight.js/lib/languages/coq"),
	cos: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/cos")
			: nodeRequire("highlight.js/lib/languages/cos"),
	cpp: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/cpp")
			: nodeRequire("highlight.js/lib/languages/cpp"),
	crmsh: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/crmsh")
			: nodeRequire("highlight.js/lib/languages/crmsh"),
	crystal: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/crystal")
			: nodeRequire("highlight.js/lib/languages/crystal"),
	csharp: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/csharp")
			: nodeRequire("highlight.js/lib/languages/csharp"),
	csp: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/csp")
			: nodeRequire("highlight.js/lib/languages/csp"),
	css: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/css")
			: nodeRequire("highlight.js/lib/languages/css"),
	d: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/d")
			: nodeRequire("highlight.js/lib/languages/d"),
	markdown: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/markdown")
			: nodeRequire("highlight.js/lib/languages/markdown"),
	dart: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/dart")
			: nodeRequire("highlight.js/lib/languages/dart"),
	delphi: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/delphi")
			: nodeRequire("highlight.js/lib/languages/delphi"),
	diff: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/diff")
			: nodeRequire("highlight.js/lib/languages/diff"),
	django: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/django")
			: nodeRequire("highlight.js/lib/languages/django"),
	dns: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/dns")
			: nodeRequire("highlight.js/lib/languages/dns"),
	dockerfile: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/dockerfile")
			: nodeRequire("highlight.js/lib/languages/dockerfile"),
	dos: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/dos")
			: nodeRequire("highlight.js/lib/languages/dos"),
	dsconfig: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/dsconfig")
			: nodeRequire("highlight.js/lib/languages/dsconfig"),
	dts: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/dts")
			: nodeRequire("highlight.js/lib/languages/dts"),
	dust: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/dust")
			: nodeRequire("highlight.js/lib/languages/dust"),
	ebnf: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/ebnf")
			: nodeRequire("highlight.js/lib/languages/ebnf"),
	elixir: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/elixir")
			: nodeRequire("highlight.js/lib/languages/elixir"),
	elm: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/elm")
			: nodeRequire("highlight.js/lib/languages/elm"),
	ruby: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/ruby")
			: nodeRequire("highlight.js/lib/languages/ruby"),
	erb: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/erb")
			: nodeRequire("highlight.js/lib/languages/erb"),
	"erlang-repl": () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/erlang-repl")
			: nodeRequire("highlight.js/lib/languages/erlang-repl"),
	erlang: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/erlang")
			: nodeRequire("highlight.js/lib/languages/erlang"),
	excel: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/excel")
			: nodeRequire("highlight.js/lib/languages/excel"),
	fix: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/fix")
			: nodeRequire("highlight.js/lib/languages/fix"),
	flix: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/flix")
			: nodeRequire("highlight.js/lib/languages/flix"),
	fortran: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/fortran")
			: nodeRequire("highlight.js/lib/languages/fortran"),
	freedesktop: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/freedesktop")
			: nodeRequire("highlight.js/lib/languages/freedesktop"),
	fsharp: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/fsharp")
			: nodeRequire("highlight.js/lib/languages/fsharp"),
	gams: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/gams")
			: nodeRequire("highlight.js/lib/languages/gams"),
	gauss: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/gauss")
			: nodeRequire("highlight.js/lib/languages/gauss"),
	gcode: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/gcode")
			: nodeRequire("highlight.js/lib/languages/gcode"),
	gherkin: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/gherkin")
			: nodeRequire("highlight.js/lib/languages/gherkin"),
	glsl: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/glsl")
			: nodeRequire("highlight.js/lib/languages/glsl"),
	gml: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/gml")
			: nodeRequire("highlight.js/lib/languages/gml"),
	go: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/go")
			: nodeRequire("highlight.js/lib/languages/go"),
	golo: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/golo")
			: nodeRequire("highlight.js/lib/languages/golo"),
	gradle: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/gradle")
			: nodeRequire("highlight.js/lib/languages/gradle"),
	graphql: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/graphql")
			: nodeRequire("highlight.js/lib/languages/graphql"),
	groovy: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/groovy")
			: nodeRequire("highlight.js/lib/languages/groovy"),
	haml: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/haml")
			: nodeRequire("highlight.js/lib/languages/haml"),
	handlebars: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/handlebars")
			: nodeRequire("highlight.js/lib/languages/handlebars"),
	haskell: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/haskell")
			: nodeRequire("highlight.js/lib/languages/haskell"),
	haxe: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/haxe")
			: nodeRequire("highlight.js/lib/languages/haxe"),
	hsp: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/hsp")
			: nodeRequire("highlight.js/lib/languages/hsp"),
	http: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/http")
			: nodeRequire("highlight.js/lib/languages/http"),
	hy: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/hy")
			: nodeRequire("highlight.js/lib/languages/hy"),
	inform7: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/inform7")
			: nodeRequire("highlight.js/lib/languages/inform7"),
	ini: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/ini")
			: nodeRequire("highlight.js/lib/languages/ini"),
	irpf90: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/irpf90")
			: nodeRequire("highlight.js/lib/languages/irpf90"),
	isbl: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/isbl")
			: nodeRequire("highlight.js/lib/languages/isbl"),
	java: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/java")
			: nodeRequire("highlight.js/lib/languages/java"),
	javascript: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/javascript")
			: nodeRequire("highlight.js/lib/languages/javascript"),
	"jboss-cli": () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/jboss-cli")
			: nodeRequire("highlight.js/lib/languages/jboss-cli"),
	json: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/json")
			: nodeRequire("highlight.js/lib/languages/json"),
	julia: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/julia")
			: nodeRequire("highlight.js/lib/languages/julia"),
	"julia-repl": () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/julia-repl")
			: nodeRequire("highlight.js/lib/languages/julia-repl"),
	kotlin: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/kotlin")
			: nodeRequire("highlight.js/lib/languages/kotlin"),
	lasso: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/lasso")
			: nodeRequire("highlight.js/lib/languages/lasso"),
	latex: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/latex")
			: nodeRequire("highlight.js/lib/languages/latex"),
	ldif: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/ldif")
			: nodeRequire("highlight.js/lib/languages/ldif"),
	leaf: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/leaf")
			: nodeRequire("highlight.js/lib/languages/leaf"),
	less: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/less")
			: nodeRequire("highlight.js/lib/languages/less"),
	lisp: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/lisp")
			: nodeRequire("highlight.js/lib/languages/lisp"),
	livecodeserver: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/livecodeserver")
			: nodeRequire("highlight.js/lib/languages/livecodeserver"),
	livescript: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/livescript")
			: nodeRequire("highlight.js/lib/languages/livescript"),
	llvm: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/llvm")
			: nodeRequire("highlight.js/lib/languages/llvm"),
	lsl: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/lsl")
			: nodeRequire("highlight.js/lib/languages/lsl"),
	lua: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/lua")
			: nodeRequire("highlight.js/lib/languages/lua"),
	makefile: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/makefile")
			: nodeRequire("highlight.js/lib/languages/makefile"),
	mathematica: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/mathematica")
			: nodeRequire("highlight.js/lib/languages/mathematica"),
	matlab: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/matlab")
			: nodeRequire("highlight.js/lib/languages/matlab"),
	maxima: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/maxima")
			: nodeRequire("highlight.js/lib/languages/maxima"),
	mel: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/mel")
			: nodeRequire("highlight.js/lib/languages/mel"),
	mercury: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/mercury")
			: nodeRequire("highlight.js/lib/languages/mercury"),
	mipsasm: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/mipsasm")
			: nodeRequire("highlight.js/lib/languages/mipsasm"),
	mizar: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/mizar")
			: nodeRequire("highlight.js/lib/languages/mizar"),
	perl: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/perl")
			: nodeRequire("highlight.js/lib/languages/perl"),
	mojolicious: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/mojolicious")
			: nodeRequire("highlight.js/lib/languages/mojolicious"),
	monkey: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/monkey")
			: nodeRequire("highlight.js/lib/languages/monkey"),
	moonscript: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/moonscript")
			: nodeRequire("highlight.js/lib/languages/moonscript"),
	n1ql: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/n1ql")
			: nodeRequire("highlight.js/lib/languages/n1ql"),
	nestedtext: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/nestedtext")
			: nodeRequire("highlight.js/lib/languages/nestedtext"),
	nginx: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/nginx")
			: nodeRequire("highlight.js/lib/languages/nginx"),
	nim: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/nim")
			: nodeRequire("highlight.js/lib/languages/nim"),
	nix: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/nix")
			: nodeRequire("highlight.js/lib/languages/nix"),
	"node-repl": () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/node-repl")
			: nodeRequire("highlight.js/lib/languages/node-repl"),
	nsis: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/nsis")
			: nodeRequire("highlight.js/lib/languages/nsis"),
	objectivec: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/objectivec")
			: nodeRequire("highlight.js/lib/languages/objectivec"),
	ocaml: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/ocaml")
			: nodeRequire("highlight.js/lib/languages/ocaml"),
	openscad: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/openscad")
			: nodeRequire("highlight.js/lib/languages/openscad"),
	oxygene: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/oxygene")
			: nodeRequire("highlight.js/lib/languages/oxygene"),
	parser3: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/parser3")
			: nodeRequire("highlight.js/lib/languages/parser3"),
	pf: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/pf")
			: nodeRequire("highlight.js/lib/languages/pf"),
	pgsql: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/pgsql")
			: nodeRequire("highlight.js/lib/languages/pgsql"),
	php: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/php")
			: nodeRequire("highlight.js/lib/languages/php"),
	"php-template": () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/php-template")
			: nodeRequire("highlight.js/lib/languages/php-template"),
	plaintext: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/plaintext")
			: nodeRequire("highlight.js/lib/languages/plaintext"),
	pony: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/pony")
			: nodeRequire("highlight.js/lib/languages/pony"),
	powershell: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/powershell")
			: nodeRequire("highlight.js/lib/languages/powershell"),
	processing: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/processing")
			: nodeRequire("highlight.js/lib/languages/processing"),
	profile: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/profile")
			: nodeRequire("highlight.js/lib/languages/profile"),
	prolog: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/prolog")
			: nodeRequire("highlight.js/lib/languages/prolog"),
	properties: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/properties")
			: nodeRequire("highlight.js/lib/languages/properties"),
	protobuf: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/protobuf")
			: nodeRequire("highlight.js/lib/languages/protobuf"),
	puppet: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/puppet")
			: nodeRequire("highlight.js/lib/languages/puppet"),
	purebasic: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/purebasic")
			: nodeRequire("highlight.js/lib/languages/purebasic"),
	python: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/python")
			: nodeRequire("highlight.js/lib/languages/python"),
	"python-repl": () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/python-repl")
			: nodeRequire("highlight.js/lib/languages/python-repl"),
	q: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/q")
			: nodeRequire("highlight.js/lib/languages/q"),
	qml: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/qml")
			: nodeRequire("highlight.js/lib/languages/qml"),
	r: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/r")
			: nodeRequire("highlight.js/lib/languages/r"),
	reasonml: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/reasonml")
			: nodeRequire("highlight.js/lib/languages/reasonml"),
	rib: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/rib")
			: nodeRequire("highlight.js/lib/languages/rib"),
	roboconf: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/roboconf")
			: nodeRequire("highlight.js/lib/languages/roboconf"),
	routeros: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/routeros")
			: nodeRequire("highlight.js/lib/languages/routeros"),
	rsl: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/rsl")
			: nodeRequire("highlight.js/lib/languages/rsl"),
	ruleslanguage: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/ruleslanguage")
			: nodeRequire("highlight.js/lib/languages/ruleslanguage"),
	rust: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/rust")
			: nodeRequire("highlight.js/lib/languages/rust"),
	sas: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/sas")
			: nodeRequire("highlight.js/lib/languages/sas"),
	scala: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/scala")
			: nodeRequire("highlight.js/lib/languages/scala"),
	scheme: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/scheme")
			: nodeRequire("highlight.js/lib/languages/scheme"),
	scilab: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/scilab")
			: nodeRequire("highlight.js/lib/languages/scilab"),
	scss: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/scss")
			: nodeRequire("highlight.js/lib/languages/scss"),
	shell: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/shell")
			: nodeRequire("highlight.js/lib/languages/shell"),
	smali: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/smali")
			: nodeRequire("highlight.js/lib/languages/smali"),
	smalltalk: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/smalltalk")
			: nodeRequire("highlight.js/lib/languages/smalltalk"),
	sml: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/sml")
			: nodeRequire("highlight.js/lib/languages/sml"),
	sqf: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/sqf")
			: nodeRequire("highlight.js/lib/languages/sqf"),
	sql: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/sql")
			: nodeRequire("highlight.js/lib/languages/sql"),
	stan: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/stan")
			: nodeRequire("highlight.js/lib/languages/stan"),
	stata: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/stata")
			: nodeRequire("highlight.js/lib/languages/stata"),
	step21: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/step21")
			: nodeRequire("highlight.js/lib/languages/step21"),
	stylus: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/stylus")
			: nodeRequire("highlight.js/lib/languages/stylus"),
	subunit: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/subunit")
			: nodeRequire("highlight.js/lib/languages/subunit"),
	swift: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/swift")
			: nodeRequire("highlight.js/lib/languages/swift"),
	taggerscript: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/taggerscript")
			: nodeRequire("highlight.js/lib/languages/taggerscript"),
	yaml: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/yaml")
			: nodeRequire("highlight.js/lib/languages/yaml"),
	tap: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/tap")
			: nodeRequire("highlight.js/lib/languages/tap"),
	tcl: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/tcl")
			: nodeRequire("highlight.js/lib/languages/tcl"),
	thrift: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/thrift")
			: nodeRequire("highlight.js/lib/languages/thrift"),
	tp: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/tp")
			: nodeRequire("highlight.js/lib/languages/tp"),
	twig: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/twig")
			: nodeRequire("highlight.js/lib/languages/twig"),
	typescript: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/typescript")
			: nodeRequire("highlight.js/lib/languages/typescript"),
	vala: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/vala")
			: nodeRequire("highlight.js/lib/languages/vala"),
	vbnet: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/vbnet")
			: nodeRequire("highlight.js/lib/languages/vbnet"),
	vbscript: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/vbscript")
			: nodeRequire("highlight.js/lib/languages/vbscript"),
	"vbscript-html": () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/vbscript-html")
			: nodeRequire("highlight.js/lib/languages/vbscript-html"),
	verilog: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/verilog")
			: nodeRequire("highlight.js/lib/languages/verilog"),
	vhdl: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/vhdl")
			: nodeRequire("highlight.js/lib/languages/vhdl"),
	vim: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/vim")
			: nodeRequire("highlight.js/lib/languages/vim"),
	wasm: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/wasm")
			: nodeRequire("highlight.js/lib/languages/wasm"),
	wren: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/wren")
			: nodeRequire("highlight.js/lib/languages/wren"),
	x86asm: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/x86asm")
			: nodeRequire("highlight.js/lib/languages/x86asm"),
	xl: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/xl")
			: nodeRequire("highlight.js/lib/languages/xl"),
	xquery: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/xquery")
			: nodeRequire("highlight.js/lib/languages/xquery"),
	zephir: () =>
		typeof require === "function"
			? require("highlight.js/lib/languages/zephir")
			: nodeRequire("highlight.js/lib/languages/zephir"),
};

/** Synchronously load and cache a single highlight.js language module on demand. */
export function loadHighlightLanguage(canonicalName: string): LanguageFn | undefined {
	const existing = loadedLanguages[canonicalName];
	if (existing) return existing;
	const loader = Object.hasOwn(languageLoaders, canonicalName) ? languageLoaders[canonicalName] : undefined;
	if (!loader) return undefined;
	const loaded = normalizeLanguageModule(loader());
	loadedLanguages[canonicalName] = loaded;
	return loaded;
}

export const HIGHLIGHT_LANGUAGE_MODULES: Record<string, LanguageFn> = new Proxy(loadedLanguages, {
	get(_target, prop) {
		return typeof prop === "string" ? loadHighlightLanguage(prop) : undefined;
	},
	has(_target, prop) {
		return typeof prop === "string" && Object.hasOwn(languageLoaders, prop);
	},
	ownKeys() {
		return Object.keys(languageLoaders);
	},
	getOwnPropertyDescriptor(_target, prop) {
		if (typeof prop !== "string" || !Object.hasOwn(languageLoaders, prop)) return undefined;
		return { configurable: true, enumerable: true, writable: true, value: loadHighlightLanguage(prop) };
	},
});

export const HIGHLIGHT_LANGUAGE_ALIASES: Record<string, string> = {
	as: "actionscript",
	asc: "angelscript",
	apacheconf: "apache",
	osascript: "applescript",
	ino: "arduino",
	arm: "armasm",
	html: "xml",
	xhtml: "xml",
	rss: "xml",
	atom: "xml",
	xjb: "xml",
	xsd: "xml",
	xsl: "xml",
	plist: "xml",
	wsf: "xml",
	svg: "xml",
	adoc: "asciidoc",
	ahk: "autohotkey",
	"x++": "axapta",
	sh: "bash",
	zsh: "bash",
	bf: "brainfuck",
	h: "c",
	capnp: "capnproto",
	icl: "clean",
	dcl: "clean",
	clj: "clojure",
	edn: "clojure",
	"cmake.in": "cmake",
	coffee: "coffeescript",
	cson: "coffeescript",
	iced: "coffeescript",
	cls: "cos",
	cc: "cpp",
	"c++": "cpp",
	"h++": "cpp",
	hpp: "cpp",
	hh: "cpp",
	hxx: "cpp",
	cxx: "cpp",
	crm: "crmsh",
	pcmk: "crmsh",
	cr: "crystal",
	cs: "csharp",
	"c#": "csharp",
	md: "markdown",
	mkdown: "markdown",
	mkd: "markdown",
	dpr: "delphi",
	dfm: "delphi",
	pas: "delphi",
	pascal: "delphi",
	patch: "diff",
	jinja: "django",
	bind: "dns",
	zone: "dns",
	docker: "dockerfile",
	bat: "dos",
	batch: "dos",
	cmd: "dos",
	dst: "dust",
	ex: "elixir",
	exs: "elixir",
	rb: "ruby",
	gemspec: "ruby",
	podspec: "ruby",
	thor: "ruby",
	irb: "ruby",
	erl: "erlang",
	xlsx: "excel",
	xls: "excel",
	f90: "fortran",
	f95: "fortran",
	desktop: "freedesktop",
	systemd: "freedesktop",
	fs: "fsharp",
	"f#": "fsharp",
	gms: "gams",
	gss: "gauss",
	nc: "gcode",
	feature: "gherkin",
	golang: "go",
	gql: "graphql",
	hbs: "handlebars",
	"html.hbs": "handlebars",
	"html.handlebars": "handlebars",
	htmlbars: "handlebars",
	hs: "haskell",
	hx: "haxe",
	https: "http",
	hylang: "hy",
	i7: "inform7",
	toml: "ini",
	jsp: "java",
	js: "javascript",
	jsx: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	"wildfly-cli": "jboss-cli",
	jsonc: "json",
	json5: "json",
	jldoctest: "julia-repl",
	kt: "kotlin",
	kts: "kotlin",
	ktm: "kotlin",
	ktx: "kotlin",
	ls: "livescript",
	lassoscript: "lasso",
	tex: "latex",
	pluto: "lua",
	mk: "makefile",
	mak: "makefile",
	make: "makefile",
	mma: "mathematica",
	wl: "mathematica",
	m: "mercury",
	moo: "mercury",
	mips: "mipsasm",
	pl: "perl",
	pm: "perl",
	moon: "moonscript",
	nt: "nestedtext",
	nginxconf: "nginx",
	nixos: "nix",
	mm: "objectivec",
	objc: "objectivec",
	"obj-c": "objectivec",
	"obj-c++": "objectivec",
	"objective-c++": "objectivec",
	ml: "sml",
	scad: "openscad",
	"pf.conf": "pf",
	postgres: "pgsql",
	postgresql: "pgsql",
	text: "plaintext",
	txt: "plaintext",
	pwsh: "powershell",
	ps: "powershell",
	ps1: "powershell",
	pde: "processing",
	proto: "protobuf",
	pp: "puppet",
	pb: "purebasic",
	pbi: "purebasic",
	py: "python",
	gyp: "python",
	ipython: "python",
	pycon: "python-repl",
	k: "q",
	kdb: "q",
	qt: "qml",
	re: "reasonml",
	graph: "roboconf",
	instances: "roboconf",
	mikrotik: "routeros",
	rs: "rust",
	scm: "scheme",
	sci: "scilab",
	console: "shell",
	shellsession: "shell",
	st: "smalltalk",
	stanfuncs: "stan",
	do: "stata",
	ado: "stata",
	p21: "step21",
	step: "step21",
	stp: "step21",
	styl: "stylus",
	yml: "yaml",
	tk: "tcl",
	craftcms: "twig",
	ts: "typescript",
	tsx: "typescript",
	mts: "typescript",
	cts: "typescript",
	vb: "vbnet",
	vbs: "vbscript",
	v: "verilog",
	sv: "verilog",
	svh: "verilog",
	tao: "xl",
	xpath: "xquery",
	xq: "xquery",
	xqm: "xquery",
	zep: "zephir",
};
