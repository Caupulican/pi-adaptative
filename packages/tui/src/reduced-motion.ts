/** Reduced-motion detection for terminal spinners and periodic visual effects. */

const EXPLICIT_OFF_VALUES = new Set(["0", "false", "no", "off"]);

/**
 * Return whether terminal animations and periodic visual effects should be disabled.
 *
 * Precedence:
 * 1. Canonical `PI_REDUCED_MOTION`, then legacy `PI_REDUCE_MOTION`: `"0" | "false" | "no" | "off"` forces motion on
 *    (`false`, overriding `CI` and `!isTTY`), while any other non-empty value disables motion (`true`).
 * 2. `CI` (non-empty and not `"0"` / `"false"`) disables motion (`true`).
 * 3. Non-TTY output (`!isTTY`) disables motion (`true`).
 */
export function isReducedMotion(
	env: NodeJS.ProcessEnv = process.env,
	isTTY: boolean | undefined = process.stdout.isTTY,
): boolean {
	const explicit = env.PI_REDUCED_MOTION?.trim() || env.PI_REDUCE_MOTION?.trim();
	if (explicit) {
		return !EXPLICIT_OFF_VALUES.has(explicit.toLowerCase());
	}
	const ci = env.CI?.trim();
	if (ci && ci !== "0" && ci.toLowerCase() !== "false") {
		return true;
	}
	return !isTTY;
}
