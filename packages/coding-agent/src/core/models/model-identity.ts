/** Model references for routing and opaque keys for exact provider and model membership. */
export function formatModelRef(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

/** Stored favorites and delegation contracts name the field modelId, even if a record has another id. */
export function formatModelBinding(binding: { provider: string; modelId: string }): string {
	return formatModelRef({ provider: binding.provider, id: binding.modelId });
}

/** A slash may be part of an ID. Membership keys never need to be parsed as display references. */
export function modelIdentityKey(provider: string, id: string): string {
	return `${provider}\0${id}`;
}
