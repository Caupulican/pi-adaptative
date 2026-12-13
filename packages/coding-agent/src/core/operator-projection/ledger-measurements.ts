/** Numeric samples shared by live decision pricing and read-only ledger reports. */
import { asInteger } from "./semantic-evaluation-row.ts";

export function ledgerSamples(rows: readonly Record<string, unknown>[], column: string): number[] {
	const values: number[] = [];
	for (const row of rows) {
		const value = asInteger(row[column]);
		if (value !== undefined) values.push(value);
	}
	return values;
}

/** Token and millisecond measurements round a midpoint. A route estimate keeps fractional requests. */
export function sortedMedian(values: readonly number[], midpoint: "rounded" | "exact"): number | undefined {
	if (values.length === 0) return undefined;
	const middle = Math.floor(values.length / 2);
	if (values.length % 2) return values[middle];
	const mean = (values[middle - 1]! + values[middle]!) / 2;
	return midpoint === "rounded" ? Math.round(mean) : mean;
}
