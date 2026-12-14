/** Opt-in independent inventory repairs followed by a graded reconciliation of all three streams. */
import { isDeepStrictEqual } from "node:util";
import { fixtureObservation } from "../lib/fixture-module.mjs";

const modules = [
	["inventory/stock.ts", "stock"],
	["inventory/reservations.ts", "reservations"],
	["inventory/shipments.ts", "shipments"],
];

// This reference uses ordered identity selection followed by summation, independently of candidate code.
function totals(rows, kind) {
	const selected = new Map();
	for (const row of rows) {
		const key = kind === "stock" ? JSON.stringify([row.warehouse, row.sku]) : row.id;
		const previous = selected.get(key);
		if (!previous || row.revision > previous.revision) selected.set(key, row);
	}
	const result = new Map();
	for (const row of selected.values()) {
		if (kind === "reservations" && row.state !== "active") continue;
		if (kind === "shipments" && row.state !== "shipped") continue;
		result.set(row.sku, (result.get(row.sku) ?? 0) + row.quantity);
	}
	return Object.fromEntries(result);
}

function reconciled(stock, reservations, shipments) {
	return Object.fromEntries(
		[...new Set([...Object.keys(stock), ...Object.keys(reservations), ...Object.keys(shipments)])].map((sku) => {
			const onHand = Object.hasOwn(stock, sku) ? stock[sku] : 0;
			const reserved = Object.hasOwn(reservations, sku) ? reservations[sku] : 0;
			const shipped = Object.hasOwn(shipments, sku) ? shipments[sku] : 0;
			const balance = onHand - reserved - shipped;
			return [sku, { onHand, reserved, shipped, available: Math.max(0, balance), shortage: Math.max(0, -balance) }];
		}),
	);
}

const samples = [
	[
		{ warehouse: "north", sku: "a", revision: 0, quantity: 20 },
		{ warehouse: "north", sku: "a", revision: 2, quantity: 0 },
		{ warehouse: "south", sku: "a", revision: 1, quantity: 8 },
		{ warehouse: "north", sku: "a", revision: 1, quantity: 99 },
		{ warehouse: "south", sku: "b", revision: 0, quantity: 5 },
		{ warehouse: "south", sku: "b", revision: 0, quantity: 90 },
		{ warehouse: "x/y", sku: "z", revision: 1, quantity: 3 },
		{ warehouse: "x", sku: "y/z", revision: 1, quantity: 4 },
		{ warehouse: "north", sku: "__proto__", revision: 0, quantity: 7 },
		{ warehouse: "north", sku: "zero-stock", revision: 0, quantity: 0 },
	],
	[
		{ id: "r1", sku: "a", revision: 0, quantity: 7, state: "active" },
		{ id: "r1", sku: "b", revision: 2, quantity: 4, state: "active" },
		{ id: "r1", sku: "a", revision: 1, quantity: 99, state: "active" },
		{ id: "r2", sku: "a", revision: 1, quantity: 3, state: "active" },
		{ id: "r2", sku: "a", revision: 2, quantity: 3, state: "released" },
		{ id: "r3", sku: "a", revision: 0, quantity: 0, state: "active" },
		{ id: "r4", sku: "b", revision: 1, quantity: 2, state: "active" },
		{ id: "r4", sku: "b", revision: 1, quantity: 9, state: "active" },
		{ id: "__proto__", sku: "__proto__", revision: 0, quantity: 2, state: "active" },
		{ id: "r5", sku: "only-reserved", revision: 0, quantity: 3, state: "active" },
		{ id: "r6", sku: "zero-reserved", revision: 0, quantity: 0, state: "active" },
	],
	[
		{ id: "s1", sku: "a", revision: 0, quantity: 4, state: "pending" },
		{ id: "s1", sku: "a", revision: 1, quantity: 4, state: "shipped" },
		{ id: "s2", sku: "a", revision: 0, quantity: 99, state: "shipped" },
		{ id: "s2", sku: "a", revision: 1, quantity: 99, state: "cancelled" },
		{ id: "s3", sku: "b", revision: 0, quantity: 1, state: "shipped" },
		{ id: "s3", sku: "b", revision: 0, quantity: 7, state: "shipped" },
		{ id: "s4", sku: "a", revision: 1, quantity: 0, state: "shipped" },
		{ id: "s5", sku: "a", revision: 0, quantity: 20, state: "shipped" },
		{ id: "s5", sku: "b", revision: 1, quantity: 2, state: "shipped" },
		{ id: "__proto__", sku: "__proto__", revision: 0, quantity: 1, state: "shipped" },
		{ id: "s6", sku: "only-shipped", revision: 0, quantity: 2, state: "shipped" },
		{ id: "s7", sku: "only-pending", revision: 0, quantity: 3, state: "pending" },
		{ id: "s8", sku: "zero-shipped", revision: 0, quantity: 0, state: "shipped" },
	],
];

export const inventoryCase = {
	id: "inventory-reconciliation",
	kind: "parallel inventory repairs with integrated reconciliation",
	prompt:
		"Repair the four self-contained exported functions under inventory/. Each function is independently consumed and must not import another module or modify its arguments. stock(rows) receives {warehouse,sku,revision,quantity} snapshots. Select the greatest numeric revision per warehouse/SKU pair, keeping the first row on equal revision, then sum quantities per SKU across warehouses. reservations(rows) receives {id,sku,revision,quantity,state} records. Select the greatest revision per reservation id (first row on ties), then sum only active records per SKU. Released records contribute nothing. shipments(rows) uses the same identity/revision rule for shipment ids and sums only shipped records; pending and cancelled records contribute nothing. A reservation or shipment may change SKU in a later revision. Replay must not double-count. Quantities and revisions are nonnegative integers, including zero. Every identity is a nonempty arbitrary string, including __proto__ and strings containing separators. A selected contributing row with zero quantity still creates its SKU total. reconcile(stockTotals,reservationTotals,shipmentTotals) takes those three numeric records and returns a record keyed by their union of SKUs. Each value must be {onHand,reserved,shipped,available,shortage}, defaulting missing totals to zero, with available=max(0,onHand-reserved-shipped) and shortage=max(0,reserved+shipped-onHand). Return {} for empty input. Keep all export names. Change only these four files. Choose your own execution approach.",
	files: Object.fromEntries([
		...modules.map(([path, name]) => [
			path,
			`export function ${name}(rows: any[]): Record<string, number> { return {}; }\n`,
		]),
		[
			"inventory/reconcile.ts",
			"export function reconcile(stock: Record<string, number>, reservations: Record<string, number>, shipments: Record<string, number>) { return {}; }\n",
		],
	]),
	writable: [...modules.map(([path]) => path), "inventory/reconcile.ts"],
	check(files) {
		// Reverse order changes tie winners. Replays must preserve the original tie winner.
		for (const inputs of [
			samples,
			samples.map((rows) => [...rows].reverse()),
			samples.map((rows) => [...rows, ...rows]),
			[samples[0], [], []],
			[[], samples[1], []],
			[[], [], samples[2]],
			[[], [], []],
		]) {
			const observed = [];
			for (const [index, [path, name]] of modules.entries()) {
				const rows = inputs[index];
				try {
					const result = JSON.parse(
						fixtureObservation(
							files[path],
							`(() => { const rows = ${JSON.stringify(rows)}; const out = module.exports.${name}(rows); return {out, after:rows}; })()`,
						),
					);
					if (!isDeepStrictEqual(result.after, rows)) return [`Preserve the input rows in ${path}.`];
					if (!isDeepStrictEqual(result.out, totals(rows, name)))
						return [`Check latest revisions, ties, zero, SKU changes, identity keys and aggregation in ${path}.`];
					observed.push(result.out);
				} catch {
					return [`Keep ${path} self-contained and return the requested numeric totals.`];
				}
			}
			try {
				const result = JSON.parse(
					fixtureObservation(
						files["inventory/reconcile.ts"],
						`(() => { const inputs = JSON.parse(${JSON.stringify(JSON.stringify(observed))}); const out = module.exports.reconcile(...inputs); return {out, after:inputs}; })()`,
					),
				);
				if (!isDeepStrictEqual(result.after, observed))
					return ["Preserve all three input total records during reconciliation."];
				if (isDeepStrictEqual(result.out, reconciled(...observed))) continue;
			} catch {
				// An invalid export or result is a stable task failure, independent of worker claims.
			}
			return [
				"Reconcile all SKUs from the three streams, preserving zero totals and computing available stock and shortages.",
			];
		}
		return [];
	},
};
