// The Instance id: the name of one Instance on an Instance stack. Every Durable Object key of an Instance starts with
// its id and a slash, so two Instances on one stack never share an object.

declare const brand: unique symbol;

/** The id of one Instance on an Instance stack. */
export type InstanceId = string & { readonly [brand]: "InstanceId" };

/** Lower-case letters, digits and hyphens: an id can never hold the slash that ends it in a key. */
const PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Check that `value` is a valid Instance id. */
export function instanceId(value: string): InstanceId {
	if (!PATTERN.test(value)) {
		throw new Error(`Instance id ${JSON.stringify(value)}: must be 1 to 63 lower-case letters, digits and hyphens, and start with a letter or digit`);
	}
	return value as InstanceId;
}

/** The one Instance of a self-hosted Instance stack. */
export const SELF_HOSTED: InstanceId = instanceId("self-hosted");

/** The key of a Durable Object (a session or an aggregate) of `instance`: the Instance id, a slash, then `key`. */
export function objectKey(instance: InstanceId, key: string): string {
	return `${instance}/${key}`;
}

/** The Instance id that an object key starts with, or `undefined` when the key belongs to no Instance. */
export function instanceOfKey(key: string): InstanceId | undefined {
	const slash = key.indexOf("/");
	const id = slash < 0 ? "" : key.slice(0, slash);
	return PATTERN.test(id) ? (id as InstanceId) : undefined;
}
