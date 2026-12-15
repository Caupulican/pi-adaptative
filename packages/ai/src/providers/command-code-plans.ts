/** Public Command Code plan names and the existing account estimates for recognized plan IDs. */
interface PlanSpec {
	readonly key: string;
	readonly label: string;
	readonly catalogLabel?: string;
	readonly monthlyCredits: number;
}

const KNOWN_PLAN_SPECS: readonly PlanSpec[] = [
	{ key: "teams_pro", label: "Teams Pro", monthlyCredits: 40 },
	{ key: "provider", label: "Provider", monthlyCredits: 15 },
	{ key: "pro_v1", label: "Pro v1", catalogLabel: "Pro", monthlyCredits: 80 },
	{ key: "go_v1", label: "Go v1", catalogLabel: "Go", monthlyCredits: 10 },
	{ key: "ultra", label: "Ultra", monthlyCredits: 300 },
	{ key: "goat", label: "GOAT", monthlyCredits: 70 },
	{ key: "max", label: "Max", monthlyCredits: 150 },
	{ key: "pro", label: "Pro", monthlyCredits: 30 },
	{ key: "go", label: "Go", monthlyCredits: 10 },
];

export function normalizePlanKey(planId: string): string {
	return planId
		.trim()
		.toLowerCase()
		.replace(/^individual[-_]+/, "")
		.replace(/[-\s]+/g, "_");
}

export function matchKnownPlan(planId: string | undefined): PlanSpec | undefined {
	if (!planId?.trim()) return undefined;
	const key = normalizePlanKey(planId);
	return KNOWN_PLAN_SPECS.find((spec) => key === spec.key);
}

/** Only a recognized plan ID can supply a catalog hint. Eligibility remains account-specific. */
export function commandCodeCatalogPlan(planId: string): string | undefined {
	const plan = matchKnownPlan(planId);
	return plan?.catalogLabel ?? plan?.label;
}
