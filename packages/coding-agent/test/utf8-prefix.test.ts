import { describe, expect, it } from "vitest";
import { pageContinuousChatText } from "../src/core/memory/continuous-chat-navigation.ts";
import { utf8PrefixByBytes } from "../src/kernel/utils/bounded-value.ts";
import { tailUtf8String } from "../src/kernel/utils/truncate.ts";

describe("bounded UTF-8 content", () => {
	it("never rounds a small limit up to the next code point", () => {
		for (const budget of [0, 1, 2, 3]) {
			expect(utf8PrefixByBytes("😀x", budget)).toBe("");
			expect(tailUtf8String("x😀", budget)).toEqual({ text: "", bytes: 0 });
		}
		expect(utf8PrefixByBytes("😀x", 4)).toBe("😀");
		expect(tailUtf8String("x😀", 4)).toEqual({ text: "😀", bytes: 4 });
		expect(utf8PrefixByBytes("abc", 1, "source")).toBe("a");
	});
	it("keeps transcript cursor units distinct from UTF-8 wire text and display boundaries", () => {
		const text = "a\ud800b";
		expect(utf8PrefixByBytes(text, 4)).toBe("a\ufffd");
		expect(utf8PrefixByBytes(text, 4, "source")).toBe("a\ud800");
		expect(utf8PrefixByBytes(text, 4, "display")).toBe("a");
		expect(pageContinuousChatText([text, "😀"], 4, 0)).toEqual({ text: "a\ud800", pageCount: 3, hasMore: true });
		expect(pageContinuousChatText([text, "😀"], 4, 2)).toEqual({ text: "😀", pageCount: 3, hasMore: false });
	});
});
