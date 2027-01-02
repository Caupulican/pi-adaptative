import "./setup-tool-catalog.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { parseDocument } from "htmlparser2";
import { describe, expect, it, vi } from "vitest";
import { exportFromFile, exportSessionToHtml } from "../src/core/export-html/index.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

const here = dirname(fileURLToPath(import.meta.url));
const exportDir = join(here, "..", "src", "core", "export-html");
const templateHtml = readFileSync(join(exportDir, "template.html"), "utf-8");
const templateCss = readFileSync(join(exportDir, "template.css"), "utf-8");
const templateJs = readFileSync(join(exportDir, "template.js"), "utf-8");
const markedMinJs = readFileSync(join(exportDir, "vendor", "marked.min.js"), "utf-8");

interface HtmlNode {
	type?: string;
	name?: string;
	attribs?: Record<string, string>;
	children?: HtmlNode[];
	parent?: HtmlNode | null;
}

function findById(root: HtmlNode, id: string): HtmlNode | undefined {
	if (root.attribs?.id === id) return root;
	for (const child of root.children ?? []) {
		const found = findById(child, id);
		if (found) return found;
	}
	return undefined;
}

function hasAncestorId(node: HtmlNode | undefined, id: string): boolean {
	let current = node?.parent ?? null;
	while (current) {
		if (current.attribs?.id === id) return true;
		current = current.parent ?? null;
	}
	return false;
}

class FakeClassList {
	private set = new Set<string>();
	constructor(initial = "") {
		for (const token of initial.split(/\s+/).filter(Boolean)) this.set.add(token);
	}
	add(...tokens: string[]) {
		for (const token of tokens) this.set.add(token);
	}
	remove(...tokens: string[]) {
		for (const token of tokens) this.set.delete(token);
	}
	contains(token: string) {
		return this.set.has(token);
	}
}

class FakeElement {
	tagName: string;
	id: string;
	className: string;
	classList: FakeClassList;
	innerHTML = "";
	title = "";
	value = "";
	src = "";
	alt = "";
	hidden = false;
	inert = false;
	disabled = false;
	tabIndex = -1;
	isConnected = true;
	style: Record<string, string> = {};
	children: FakeElement[] = [];
	parentElement: FakeElement | null = null;
	private attrs = new Map<string, string>();
	private listeners = new Map<string, Array<(e: unknown) => void>>();
	private doc: FakeDocument;

	constructor(doc: FakeDocument, tagName: string, id = "", className = "") {
		this.doc = doc;
		this.tagName = tagName.toUpperCase();
		this.id = id;
		this.className = className;
		this.classList = new FakeClassList(className);
	}

	setAttribute(name: string, value: string) {
		this.attrs.set(name, String(value));
	}
	getAttribute(name: string): string | null {
		return this.attrs.get(name) ?? null;
	}
	removeAttribute(name: string) {
		this.attrs.delete(name);
	}
	appendChild(child: FakeElement) {
		child.parentElement = this;
		this.children.push(child);
		return child;
	}
	removeChild(child: FakeElement) {
		this.children = this.children.filter((c) => c !== child);
		child.parentElement = null;
		return child;
	}
	select() {}
	focus() {
		this.doc.activeElement = this;
	}
	addEventListener(type: string, handler: (e: unknown) => void) {
		const list = this.listeners.get(type) ?? [];
		list.push(handler);
		this.listeners.set(type, list);
	}
	dispatchEvent(type: string, event: Record<string, unknown>) {
		event.target ??= this;
		event.defaultPrevented ??= false;
		event.preventDefault ??= () => {
			event.defaultPrevented = true;
		};
		for (const handler of this.listeners.get(type) ?? []) {
			handler(event);
		}
	}
	contains(node: FakeElement | null): boolean {
		let cur = node;
		while (cur) {
			if (cur === this) return true;
			cur = cur.parentElement;
		}
		return false;
	}
	matchesSelector(selector: string): boolean {
		return selector
			.split(",")
			.map((s) => s.trim())
			.some((part) => {
				if (part === "a[href]") return this.tagName === "A" && this.attrs.has("href");
				if (part.startsWith(".")) return this.classList.contains(part.slice(1));
				if (part.includes(".")) {
					const [tag, cls] = part.split(".");
					return (!tag || this.tagName === tag.toUpperCase()) && this.classList.contains(cls!);
				}
				return part === ".markdown-content img" || part === "button:not([disabled])"
					? (this.tagName === "IMG" && part.includes("img")) || (this.tagName === "BUTTON" && !this.disabled)
					: this.tagName === part.toUpperCase();
			});
	}
	closest(selector: string): FakeElement | null {
		let cur: FakeElement | null = this;
		while (cur) {
			if (cur.matchesSelector(selector)) return cur;
			cur = cur.parentElement;
		}
		return null;
	}
	querySelector(selector: string): FakeElement | null {
		return this.querySelectorAll(selector)[0] ?? null;
	}
	querySelectorAll(selector: string): FakeElement[] {
		const out: FakeElement[] = [];
		const walk = (el: FakeElement) => {
			for (const child of el.children) {
				if (child.matchesSelector(selector)) out.push(child);
				walk(child);
			}
		};
		walk(this);
		return out;
	}
}

class FakeDocument {
	activeElement: FakeElement | null = null;
	body: FakeElement;
	private byId = new Map<string, FakeElement>();
	private listeners = new Map<string, Array<(e: unknown) => void>>();

	constructor() {
		this.body = new FakeElement(this, "body");
	}
	register(el: FakeElement) {
		if (el.id) this.byId.set(el.id, el);
		return el;
	}
	getElementById(id: string): FakeElement | null {
		return this.byId.get(id) ?? null;
	}
	createElement(tag: string): FakeElement {
		return new FakeElement(this, tag);
	}
	addEventListener(type: string, handler: (e: unknown) => void) {
		const list = this.listeners.get(type) ?? [];
		list.push(handler);
		this.listeners.set(type, list);
	}
	dispatchKeydown(key: string, extra: Record<string, unknown> = {}) {
		const event: Record<string, unknown> = {
			key,
			shiftKey: false,
			defaultPrevented: false,
			preventDefault() {
				this.defaultPrevented = true;
			},
			...extra,
		};
		for (const handler of this.listeners.get("keydown") ?? []) {
			handler(event);
		}
		return event;
	}
	execCommand: (commandId: string) => boolean = vi.fn(() => false);
}

function extractBetween(source: string, startMarker: string, endMarker: string): string {
	const start = source.indexOf(startMarker);
	if (start === -1) throw new Error(`Missing start marker: ${startMarker}`);
	const end = source.indexOf(endMarker, start);
	if (end === -1) throw new Error(`Missing end marker: ${endMarker}`);
	return source.slice(start, end);
}

it("exports the same saved entries but invokes custom renderers only for the live session", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-export-html-"));
	try {
		const sm = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const file = sm.getSessionFile()!;
		await expect(exportFromFile(file)).rejects.toThrow(`File not found: ${file}`);
		await expect(exportSessionToHtml(sm)).rejects.toThrow("Nothing to export yet");
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "call",
			toolName: "custom",
			isError: false,
			timestamp: 1,
			content: [],
		});
		sm.flushBufferedEntries();
		const toolRenderer = { renderCall: vi.fn(), renderResult: vi.fn(() => ({ collapsed: "custom result" })) };
		const opts = { agentDir: dir, themeName: "dark", toolRenderer };
		const read = (path: string) => {
			const html = readFileSync(path, "utf8");
			const encoded = html.match(/<script id="session-data"[^>]*>([^<]+)<\/script>/)![1];
			return JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
		};
		const saved = read(await exportFromFile(file, { ...opts, outputPath: join(dir, "saved.html") }));
		expect(toolRenderer.renderResult).not.toHaveBeenCalled();
		expect(saved).not.toHaveProperty("renderedTools");
		const live = read(await exportSessionToHtml(sm, undefined, { ...opts, outputPath: join(dir, "live.html") }));
		expect(toolRenderer.renderResult).toHaveBeenCalledOnce();
		expect(live).toEqual({ ...saved, renderedTools: { call: { resultHtmlCollapsed: "custom result" } } });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("Export HTML accessible image modal (L9) and re-entrant copyToClipboard (L10)", () => {
	it("places #image-modal outside #app and wraps rendered images in preview buttons", () => {
		const doc = parseDocument(templateHtml) as unknown as HtmlNode;
		const app = findById(doc, "app");
		const modal = findById(doc, "image-modal");
		const closeBtn = findById(doc, "modal-close");

		expect(app).toBeDefined();
		expect(modal).toBeDefined();
		expect(hasAncestorId(modal, "app")).toBe(false);
		expect(modal?.attribs?.role).toBe("dialog");
		expect(modal?.attribs?.["aria-modal"]).toBe("true");
		expect(modal?.attribs?.tabindex).toBe("-1");
		expect(closeBtn?.name).toBe("button");
		expect(closeBtn?.attribs?.type).toBe("button");

		expect(templateCss).toContain(".image-preview-btn");
		expect(templateCss).toContain(".image-preview-btn:focus-visible");
		expect(templateJs).toContain('<button type="button" class="image-preview-btn" aria-label="Preview image"><img');
	});

	it("reserves non-overlapping mobile toolbar space above code blocks for the 44px Copy button (L5)", () => {
		const mobileSlice = extractBetween(
			templateCss,
			"@media (max-width: 900px)",
			"@media (prefers-reduced-motion: reduce)",
		);
		expect(mobileSlice).toContain(".copy-code-btn");
		expect(mobileSlice).toContain("min-width: 44px");
		expect(mobileSlice).toContain("min-height: 44px");
		expect(mobileSlice).toContain("opacity: 1");
		expect(mobileSlice).toContain(".code-block-wrap");
		expect(mobileSlice).toContain("flex-direction: column");
		expect(mobileSlice).toContain(".code-block-wrap .copy-code-btn");
		expect(mobileSlice).toContain("position: static");
		expect(mobileSlice).toContain(".code-block-wrap > pre");
		expect(mobileSlice).toContain("margin-top: 0");
	});

	it("contains keyboard focus inside #image-modal, blocks background shortcuts while open, and restores opener focus", () => {
		const modalSlice = extractBetween(
			templateJs,
			"const appRoot = document.getElementById('app');",
			"// Initial render",
		);
		const doc = new FakeDocument();
		const app = doc.register(new FakeElement(doc, "div", "app"));
		const hamburger = doc.register(new FakeElement(doc, "button", "hamburger"));
		const sidebar = doc.register(new FakeElement(doc, "aside", "sidebar"));
		const searchInput = doc.register(new FakeElement(doc, "input", "tree-search"));
		const messages = doc.register(new FakeElement(doc, "div", "messages"));
		const imageModal = doc.register(new FakeElement(doc, "div", "image-modal", "image-modal"));
		imageModal.hidden = true;
		imageModal.tabIndex = -1;
		const modalClose = doc.register(new FakeElement(doc, "button", "modal-close", "modal-close"));
		const modalImage = doc.register(new FakeElement(doc, "img", "modal-image"));
		imageModal.appendChild(modalClose);
		imageModal.appendChild(modalImage);

		const previewBtn = new FakeElement(doc, "button", "", "image-preview-btn");
		const img = new FakeElement(doc, "img", "", "message-image");
		img.src = "data:image/png;base64,AAA";
		img.alt = "Diagram";
		previewBtn.appendChild(img);
		messages.appendChild(previewBtn);

		const toggleThinking = vi.fn();
		const toggleToolOutputs = vi.fn();
		const closeSidebar = vi.fn();
		const forceTreeRerender = vi.fn();

		vm.runInNewContext(modalSlice, {
			document: doc,
			sidebar,
			searchInput,
			searchQuery: "",
			closeSidebar,
			forceTreeRerender,
			isEditableTarget: (el: FakeElement | null) =>
				Boolean(el && ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(el.tagName)),
			toggleThinking,
			toggleToolOutputs,
		});

		previewBtn.focus();
		messages.dispatchEvent("click", { target: img });

		expect(imageModal.hidden).toBe(false);
		expect(imageModal.classList.contains("open")).toBe(true);
		expect(app.inert).toBe(true);
		expect(app.getAttribute("aria-hidden")).toBe("true");
		expect(hamburger.inert).toBe(true);
		expect(doc.activeElement).toBe(modalClose);

		// Shortcuts t / o must remain blocked even when focus moves to modal backdrop (non-button).
		imageModal.focus();
		doc.dispatchKeydown("t");
		doc.dispatchKeydown("o");
		expect(toggleThinking).not.toHaveBeenCalled();
		expect(toggleToolOutputs).not.toHaveBeenCalled();

		// Tab from backdrop moves focus to modalClose, and Tab / Shift+Tab from modalClose stays trapped inside the modal.
		const tabEvent = doc.dispatchKeydown("Tab");
		expect(tabEvent.defaultPrevented).toBe(true);
		expect(doc.activeElement).toBe(modalClose);
		const trappedTab = doc.dispatchKeydown("Tab");
		expect(trappedTab.defaultPrevented).toBe(true);
		expect(doc.activeElement).toBe(modalClose);
		const trappedShiftTab = doc.dispatchKeydown("Tab", { shiftKey: true });
		expect(trappedShiftTab.defaultPrevented).toBe(true);
		expect(doc.activeElement).toBe(modalClose);

		// Escape closes modal, clears inert/hidden, and restores focus to the opener button.
		const escEvent = doc.dispatchKeydown("Escape");
		expect(escEvent.defaultPrevented).toBe(true);
		expect(imageModal.hidden).toBe(true);
		expect(app.inert).toBe(false);
		expect(app.getAttribute("aria-hidden")).toBeNull();
		expect(hamburger.inert).toBe(false);
		expect(doc.activeElement).toBe(previewBtn);

		// Background shortcuts resume after modal closes.
		doc.body.focus();
		doc.dispatchKeydown("t");
		expect(toggleThinking).toHaveBeenCalledTimes(1);

		// Linked image inside a[href] must not open the modal on click or Enter/Space.
		const anchor = new FakeElement(doc, "a");
		anchor.setAttribute("href", "https://example.com/target");
		const linkedImg = new FakeElement(doc, "img", "", "message-image");
		linkedImg.src = "data:image/png;base64,BBB";
		anchor.appendChild(linkedImg);
		messages.appendChild(anchor);
		messages.dispatchEvent("click", { target: linkedImg });
		messages.dispatchEvent("keydown", { key: "Enter", target: linkedImg });
		expect(imageModal.hidden).toBe(true);
		expect(imageModal.classList.contains("open")).toBe(false);
	});

	it("renders linked Markdown images inside anchors without nested preview buttons", () => {
		const helpersSlice = extractBetween(templateJs, "function escapeHtml(text)", "/**\n       * Truncate string");
		const markedSlice = `${extractBetween(templateJs, "const strictStrikethroughRegex", "      });")}\n      });`;
		const sandbox: Record<string, unknown> = {
			hljs: { getLanguage: () => false, highlightAuto: (code: string) => ({ value: code }) },
		};
		vm.runInNewContext(markedMinJs, sandbox);
		vm.runInNewContext(`${helpersSlice}\n${markedSlice}`, sandbox);
		const marked = sandbox.marked as { parse: (src: string) => string };

		const standaloneHtml = marked.parse("![Standalone](https://example.com/a.png)");
		expect(standaloneHtml).toContain('<button type="button" class="image-preview-btn"');
		expect(standaloneHtml).toContain('<img src="https://example.com/a.png" alt="Standalone">');

		const linkedHtml = marked.parse("[![Linked](https://example.com/a.png)](https://example.com/target)");
		expect(linkedHtml).toContain(
			'<a href="https://example.com/target"><img src="https://example.com/a.png" alt="Linked"></a>',
		);
		expect(linkedHtml).not.toContain("image-preview-btn");
		expect(linkedHtml).not.toContain("<button");
	});

	it("preserves copy button idle icon/title across rapid clicks and out-of-order clipboard completions", async () => {
		vi.useFakeTimers();
		try {
			const copySlice = extractBetween(
				templateJs,
				"const copyButtonState = new WeakMap();",
				"/**\n       * Render the copy-link button HTML",
			);
			const doc = new FakeDocument();
			const writeText = vi.fn();
			const sandbox = {
				document: doc,
				navigator: { clipboard: { writeText } },
				console: { error: vi.fn() },
				setTimeout,
				clearTimeout,
				WeakMap,
			};
			const copyToClipboard = vm.runInNewContext(`${copySlice}\n;copyToClipboard;`, sandbox) as (
				text: string,
				button: FakeElement,
			) => Promise<void>;

			const btn = new FakeElement(doc, "button", "", "copy-code-btn");
			btn.innerHTML = "<svg>link</svg>";
			btn.title = "Copy code";

			// Click 1 succeeds; click 2 fires during the 1500ms feedback window while innerHTML is "✓".
			writeText.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
			await copyToClipboard("first", btn);
			expect(btn.innerHTML).toBe("✓");
			expect(btn.classList.contains("copied")).toBe(true);

			await copyToClipboard("second", btn);
			expect(btn.innerHTML).toBe("✓");
			vi.advanceTimersByTime(1500);
			expect(btn.innerHTML).toBe("<svg>link</svg>");
			expect(btn.title).toBe("Copy code");
			expect(btn.classList.contains("copied")).toBe(false);

			// Out-of-order completion: slow failure resolves AFTER newer success -> newer success must stay intact.
			let rejectFirst!: (err: Error) => void;
			let resolveSecond!: () => void;
			writeText
				.mockImplementationOnce(
					() =>
						new Promise<void>((_, reject) => {
							rejectFirst = reject;
						}),
				)
				.mockImplementationOnce(
					() =>
						new Promise<void>((resolve) => {
							resolveSecond = resolve;
						}),
				);

			const slowFailure = copyToClipboard("slow", btn);
			const fastSuccess = copyToClipboard("fast", btn);
			resolveSecond();
			await fastSuccess;
			expect(btn.innerHTML).toBe("✓");
			expect(btn.classList.contains("copied")).toBe(true);

			rejectFirst(new Error("clipboard denied"));
			await slowFailure;
			expect(btn.innerHTML).toBe("✓");
			expect(btn.classList.contains("copy-failed")).toBe(false);
			expect(btn.title).toBe("Copy code");

			vi.advanceTimersByTime(1500);
			expect(btn.innerHTML).toBe("<svg>link</svg>");
			expect(btn.title).toBe("Copy code");
		} finally {
			vi.useRealTimers();
		}
	});

	it("fences stale cross-button fallback writes and mounts fallback textarea inside open modal with full cleanup", async () => {
		const copySlice = extractBetween(
			templateJs,
			"const copyButtonState = new WeakMap();",
			"/**\n       * Render the copy-link button HTML",
		);
		const doc = new FakeDocument();
		const modal = doc.register(new FakeElement(doc, "div", "image-modal", "image-modal"));
		const modalClose = new FakeElement(doc, "button", "modal-close", "modal-close");
		modal.appendChild(modalClose);

		const removeAllRanges = vi.fn();
		const addRange = vi.fn();
		const savedRange = { id: "range-1" };
		const writeText = vi.fn();
		const execSpy = vi.fn(() => true);
		doc.execCommand = execSpy;

		const sandbox = {
			document: doc,
			window: {
				getSelection: () => ({
					rangeCount: 1,
					getRangeAt: () => savedRange,
					removeAllRanges,
					addRange,
				}),
			},
			navigator: { clipboard: { writeText } },
			console: { error: vi.fn() },
			setTimeout,
			clearTimeout,
			WeakMap,
		};
		const copyToClipboard = vm.runInNewContext(`${copySlice}\n;copyToClipboard;`, sandbox) as (
			text: string,
			button: FakeElement,
		) => Promise<void>;

		const btnA = new FakeElement(doc, "button", "", "copy-code-btn");
		btnA.innerHTML = "Copy A";
		const btnB = new FakeElement(doc, "button", "", "copy-link-btn");
		btnB.innerHTML = "Copy B";

		// Cross-button fence: A starts and rejects AFTER B starts and succeeds -> A must NOT run fallback execCommand.
		let rejectA!: (err: Error) => void;
		writeText
			.mockImplementationOnce(
				() =>
					new Promise<void>((_, reject) => {
						rejectA = reject;
					}),
			)
			.mockResolvedValueOnce(undefined);

		const copyA = copyToClipboard("payload-A", btnA);
		const copyB = copyToClipboard("payload-B", btnB);
		await copyB;
		expect(btnB.innerHTML).toBe("✓");

		rejectA(new Error("clipboard denied"));
		await copyA;
		expect(execSpy).not.toHaveBeenCalled();
		expect(doc.body.children).toHaveLength(0);

		// Fallback inside open #image-modal mounts inside modal (not inert body), restores selection/focus, and cleans up even on throw.
		modal.classList.add("open");
		modalClose.focus();
		writeText.mockRejectedValueOnce(new Error("blocked"));
		execSpy.mockImplementationOnce(() => {
			expect(modal.children.some((c) => c.tagName === "TEXTAREA")).toBe(true);
			expect(doc.body.children).toHaveLength(0);
			throw new Error("execCommand failed");
		});
		await copyToClipboard("payload-modal", btnA);
		expect(modal.children.some((c) => c.tagName === "TEXTAREA")).toBe(false);
		expect(removeAllRanges).toHaveBeenCalled();
		expect(addRange).toHaveBeenCalledWith(savedRange);
		expect(doc.activeElement).toBe(modalClose);
	});
});
