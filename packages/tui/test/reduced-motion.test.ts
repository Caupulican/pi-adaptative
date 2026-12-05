import { afterEach, describe, expect, it, vi } from "vitest";
import { Loader } from "../src/components/loader.ts";
import { isReducedMotion } from "../src/reduced-motion.ts";
import type { TUI } from "../src/tui.ts";

describe("isReducedMotion precedence", () => {
	const originalIsTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

	afterEach(() => {
		if (originalIsTtyDescriptor) {
			Object.defineProperty(process.stdout, "isTTY", originalIsTtyDescriptor);
		} else {
			delete (process.stdout as { isTTY?: boolean }).isTTY;
		}
	});

	it("treats explicit off values as higher priority than CI and non-TTY", () => {
		for (const off of ["0", "false", "no", "off", " OFF "]) {
			expect(isReducedMotion({ PI_REDUCED_MOTION: off, CI: "1" }, false)).toBe(false);
			expect(isReducedMotion({ PI_REDUCE_MOTION: off, CI: "true" }, false)).toBe(false);
		}
	});

	it("treats explicit on values as higher priority than TTY", () => {
		for (const on of ["1", "true", "yes", "on", " 1 "]) {
			expect(isReducedMotion({ PI_REDUCED_MOTION: on }, true)).toBe(true);
			expect(isReducedMotion({ PI_REDUCE_MOTION: on }, true)).toBe(true);
		}
	});

	it("prefers canonical PI_REDUCED_MOTION over legacy PI_REDUCE_MOTION on conflict and skips blank values", () => {
		expect(isReducedMotion({ PI_REDUCED_MOTION: "0", PI_REDUCE_MOTION: "1", CI: "1" }, false)).toBe(false);
		expect(isReducedMotion({ PI_REDUCED_MOTION: "1", PI_REDUCE_MOTION: "0" }, true)).toBe(true);
		expect(isReducedMotion({ PI_REDUCED_MOTION: "   ", PI_REDUCE_MOTION: "1" }, true)).toBe(true);
		expect(isReducedMotion({ PI_REDUCED_MOTION: "", PI_REDUCE_MOTION: "off", CI: "1" }, false)).toBe(false);
	});

	it("falls back to CI and controlled ambient TTY when no explicit env override is set", () => {
		expect(isReducedMotion({ CI: "true" }, true)).toBe(true);
		expect(isReducedMotion({ CI: "1" }, true)).toBe(true);
		expect(isReducedMotion({ CI: "0" }, true)).toBe(false);
		expect(isReducedMotion({ CI: "false" }, true)).toBe(false);
		expect(isReducedMotion({}, false)).toBe(true);
		expect(isReducedMotion({}, true)).toBe(false);

		Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
		expect(isReducedMotion({})).toBe(true);
		expect(isReducedMotion({}, undefined)).toBe(true);

		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		expect(isReducedMotion({})).toBe(false);
		expect(isReducedMotion({}, undefined)).toBe(false);
	});
});

describe("Loader reduced motion", () => {
	const originalReduced = process.env.PI_REDUCED_MOTION;

	afterEach(() => {
		if (originalReduced === undefined) delete process.env.PI_REDUCED_MOTION;
		else process.env.PI_REDUCED_MOTION = originalReduced;
		vi.restoreAllMocks();
	});

	it("renders static bullet without scheduling an interval when reduced motion is active", () => {
		process.env.PI_REDUCED_MOTION = "1";
		const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
		const ui = { requestRender: vi.fn() } as unknown as TUI;
		const loader = new Loader(
			ui,
			(s) => s,
			(s) => s,
			"Loading...",
		);
		try {
			expect(setIntervalSpy).not.toHaveBeenCalled();
			expect(loader.render(40).join("\n")).toContain("● Loading...");
		} finally {
			loader.stop();
		}
	});
});
