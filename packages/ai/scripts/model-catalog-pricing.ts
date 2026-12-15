/** Convert a published per-token rate. Each provider defines absent and negative rate semantics. */
export function perMillionTokenRate(raw: unknown, label: string): number | undefined {
	if (raw == null) return undefined;
	if ((typeof raw !== "number" && typeof raw !== "string") || (typeof raw === "string" && !raw.trim())) {
		throw new Error("Invalid " + label + " price");
	}
	const rate = Number(raw) * 1_000_000;
	if (!Number.isFinite(rate)) throw new Error("Invalid " + label + " price");
	return Number(rate.toPrecision(15));
}
