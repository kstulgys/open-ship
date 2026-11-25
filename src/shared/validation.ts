// Helpers for the validation of YAML files that people write, such as the Repo config and the Policy.

/**
 * `value` when it is one of `allowed`, `fallback` when it is missing. Any other value adds an error that starts with
 * `name` (the key as the error shows it) and gives `fallback`.
 */
export function oneOf<T extends string>(errors: string[], name: string, value: unknown, allowed: readonly T[], fallback: T): T {
	if (value === undefined) return fallback;
	if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
	errors.push(`${name}: must be one of ${allowed.join(", ")} (found ${JSON.stringify(value)})`);
	return fallback;
}
