import type { SteeringCertificate } from "../../src/core/steering/types.ts";

export function certificate(id: string): SteeringCertificate {
	const reference = { id: "fixture", version: "1", digest: "fixture" };
	return {
		schema_version: "1.0",
		certificate_id: id,
		objective_id: "fixture",
		checkpoint_id: "fixture",
		state_digest: "fixture",
		evidence_revision: 1,
		policy: reference,
		question_pack: reference,
		engine: { provider: "fixture", model: "fixture" },
		answers: {},
		directive: "continue",
		created_at: new Date(0).toISOString(),
	};
}
