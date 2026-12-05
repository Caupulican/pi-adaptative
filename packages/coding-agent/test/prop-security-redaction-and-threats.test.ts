import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	hasInvisibleUnicode,
	scanContextFileThreats,
	stripInvisibleUnicode,
} from "../src/core/security/context-threat-scanner.ts";
import {
	cleanRedactBound,
	hasMaskableSecretText,
	MAX_RETAINED_DIAGNOSTIC_CHARS,
	redactKnownSecrets,
	redactTokenShapes,
} from "../src/core/security/secret-text.ts";
import { convertWebContentDegrading } from "../src/core/web/web-content.ts";

describe("prop: secret redaction completeness, invisible-unicode threat stripping, and web degradation", () => {
	const alphaNumArb = fc.stringMatching(/^[A-Za-z0-9_-]{24,40}$/);
	const secretShapeArb = fc.oneof(
		alphaNumArb.map((t) => `sk-proj-${t}`),
		alphaNumArb.map((t) => `sk-ant-${t}`),
		fc.stringMatching(/^[A-Za-z0-9]{24,32}$/).map((t) => `ghp_${t}`),
		alphaNumArb.map((t) => `glpat-${t}`),
		fc.stringMatching(/^[0-9A-Za-z_-]{35}$/).map((t) => `AIza${t}`),
		fc.stringMatching(/^[A-Z0-9]{16}$/).map((t) => `AKIA${t}`),
		fc.stringMatching(/^[A-Za-z0-9-]{20,36}$/).map((t) => `xoxb-${t}`),
		fc.stringMatching(/^[A-Za-z0-9_-]{12,24}$/).map((p) => `password="${p}"`),
	);

	it("redactKnownSecrets masks every supported secret shape and is idempotent", () => {
		const prefixArb = fc.constantFrom("", " ", "\n", "token=", "(", "[");
		const suffixArb = fc.constantFrom("", " ", "\n", ",", ")", "]");

		fc.assert(
			fc.property(prefixArb, secretShapeArb, suffixArb, (prefix, secret, suffix) => {
				const text = `${prefix}${secret}${suffix}`;
				const masked = redactKnownSecrets(text);
				expect(hasMaskableSecretText(masked)).toBe(false);
				expect(redactKnownSecrets(masked)).toBe(masked);
				expect(masked).not.toContain(secret);
			}),
			{ numRuns: 150 },
		);
	});

	it("redactTokenShapes and cleanRedactBound enforce maxChars and mask embedded tokens", () => {
		const tokenArb = fc.oneof(
			alphaNumArb.map((t) => `sk-proj-${t}`),
			fc.stringMatching(/^[0-9A-Za-z_-]{35}$/).map((t) => `AIza${t}`),
			alphaNumArb.map((t) => `glpat-${t}`),
		);

		fc.assert(
			fc.property(
				fc.string({ minLength: 0, maxLength: 30 }),
				tokenArb,
				fc.string({ minLength: 0, maxLength: 30 }),
				fc.integer({ min: 16, max: MAX_RETAINED_DIAGNOSTIC_CHARS }),
				(left, token, right, maxChars) => {
					const raw = `${left} ${token} ${right}`;
					const shaped = redactTokenShapes(raw);
					expect(shaped).not.toContain(token);
					const bounded = cleanRedactBound(raw, maxChars);
					expect(bounded.length).toBeLessThanOrEqual(maxChars);
					expect(hasMaskableSecretText(bounded)).toBe(false);
				},
			),
			{ numRuns: 150 },
		);
	});

	it("stripInvisibleUnicode strips dangerous bidi/zero-width smuggling while preserving emoji ZWJ & ZWNJ", () => {
		const dangerousCharArb = fc.constantFrom("\u200B", "\u202E", "\u202A", "\u2066", "\uFEFF");
		const safeClusterArb = fc.constantFrom("👨‍👩‍👧‍👦", "می‌خواهم", "hello", "world");

		fc.assert(
			fc.property(fc.array(fc.oneof(dangerousCharArb, safeClusterArb), { minLength: 1, maxLength: 20 }), (parts) => {
				const input = parts.join(" ");
				const { cleaned, removed } = stripInvisibleUnicode(input);
				expect(hasInvisibleUnicode(cleaned)).toBe(false);
				const expectedRemoved = parts.filter((p) => "\u200B\u202E\u202A\u2066\uFEFF".includes(p)).length;
				expect(removed).toBe(expectedRemoved);
				for (const part of parts) {
					if (part === "👨‍👩‍👧‍👦" || part === "می‌خواهم") {
						expect(cleaned).toContain(part);
					}
				}
				expect(Array.isArray(scanContextFileThreats(cleaned, "strict"))).toBe(true);
			}),
			{ numRuns: 120 },
		);
	});

	it("convertWebContentDegrading degrades deeply nested HTML safely without crashing", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 180 }),
				fc.constantFrom<"markdown" | "text">("markdown", "text"),
				(depth, format) => {
					const html = `<html><body>${"<div>".repeat(depth)}<p>Safe body text</p>${"</div>".repeat(depth)}</body></html>`;
					const out = convertWebContentDegrading(html, "text/html", format, "https://example.com/page");
					expect(typeof out.content).toBe("string");
					expect(typeof out.degraded).toBe("boolean");
					expect(out.content).toContain("Safe body text");
				},
			),
			{ numRuns: 60 },
		);
	});
});
