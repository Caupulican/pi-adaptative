import { expect, it } from "vitest";
import { computePolicyPackDigest } from "../src/core/hooks/index.ts";
import {
	InMemoryValidationPolicyProvider,
	PolicyPackDigestMismatchError,
	resolveVerifiedPolicyPack,
} from "../src/core/system-one/policy-pack.ts";

it("checks both the provider's advertised digest and the requested policy pin", async () => {
	const body = { schema_version: "1.0", id: "example", version: "1", stages: [], questions: {} } as const;
	const digest = computePolicyPackDigest(body);
	const ref = { id: body.id, version: body.version, digest };
	const stale = { ...ref, digest: "0".repeat(64) };
	const provider = new InMemoryValidationPolicyProvider([{ ...body, digest }]);
	await expect(resolveVerifiedPolicyPack(provider, ref)).resolves.toEqual({ ...body, digest });
	await expect(resolveVerifiedPolicyPack(provider, stale)).rejects.toBeInstanceOf(PolicyPackDigestMismatchError);
	const mismatched = { getPolicyPack: async () => ({ ...body, ref: stale }) };
	await expect(resolveVerifiedPolicyPack(mismatched, ref)).rejects.toMatchObject({
		expectedDigest: stale.digest,
		actualDigest: digest,
	});
});
