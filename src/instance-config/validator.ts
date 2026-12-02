// The Instance config validator: it collects every problem of the Instance config, each with the path of its key, and
// reads the values that the config names in the Instance environment. The Instance config reader and the Sandbox
// backend definitions use it. It imports neither of them, so their imports have no cycle at run time.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export type Env = Readonly<Record<string, string | undefined>>;

export type Raw = Record<string, unknown>;

export class Validator {
	readonly issues: string[] = [];
	readonly env: Env;

	constructor(env: Env) {
		this.env = env;
	}

	fail(path: string, message: string): undefined {
		this.issues.push(path ? `${path}: ${message}` : message);
		return undefined;
	}

	/** A mapping whose keys are names that the caller checks, such as the Sandbox environments. */
	mapping(path: string, value: unknown): Raw | undefined {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return this.fail(path, "must be a mapping");
		return value as Raw;
	}

	object(path: string, value: unknown, allowed: readonly string[]): Raw | undefined {
		if (this.mapping(path, value) === undefined) return undefined;
		for (const key of Object.keys(value as Raw)) {
			if (!allowed.includes(key)) this.fail(join(path, key), `unknown key (allowed: ${allowed.join(", ")})`);
		}
		return value as Raw;
	}

	string(path: string, value: unknown): string | undefined {
		if (typeof value !== "string" || value.trim() === "") return this.fail(path, "must be a non-empty string");
		return value;
	}

	optionalString(path: string, value: unknown): string | undefined {
		return value === undefined ? undefined : this.string(path, value);
	}

	oneOf<T extends string>(path: string, value: unknown, options: readonly T[]): T | undefined {
		if (typeof value !== "string" || !options.includes(value as T)) {
			return this.fail(path, `must be one of: ${options.join(", ")}`);
		}
		return value as T;
	}

	integer(path: string, value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
		if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
			return this.fail(path, `must be an integer from ${min} to ${max}`);
		}
		return value;
	}

	/**
	 * A secret from `<key>_env` (the environment variable that holds it) or `<key>_file` (a file that holds it, relative to
	 * the config file). `open-ship setup` writes the GitHub App keys as files.
	 */
	secretOf(path: string, raw: Raw, key: string, baseDir: string): string | undefined {
		const envKey = `${key}_env`;
		const fileKey = `${key}_file`;
		if (raw[fileKey] === undefined) return this.secret(join(path, envKey), raw[envKey])?.value;
		if (raw[envKey] !== undefined) return this.fail(join(path, fileKey), `set ${envKey} or ${fileKey}, not both`);
		const file = this.string(join(path, fileKey), raw[fileKey]);
		if (file === undefined) return undefined;
		let value: string;
		try {
			value = readFileSync(resolve(baseDir, file), "utf8");
		} catch (error) {
			return this.fail(join(path, fileKey), `cannot read the file: ${(error as Error).message}`);
		}
		if (value.trim() === "") return this.fail(join(path, fileKey), "the file is empty");
		return value;
	}

	/** The value of the environment variable that `path` names. */
	secret(path: string, value: unknown): { env: string; value: string } | undefined {
		const name = this.string(path, value);
		if (name === undefined) return undefined;
		const secret = this.env[name];
		if (secret === undefined || secret === "") {
			return this.fail(path, `the environment variable ${name} is not set`);
		}
		return { env: name, value: secret };
	}
}

export function isRaw(value: unknown): value is Raw {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function join(path: string, key: string | number): string {
	return typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${key}` : key;
}

/**
 * An http or https URL with no slash at the end. With `required`, the message for a missing URL, the URL must be set;
 * without it, a missing URL gives `undefined`.
 */
export function readUrl(v: Validator, path: string, raw: unknown, required?: string): string | undefined {
	if (raw === undefined) return required === undefined ? undefined : v.fail(path, required);
	const url = v.string(path, raw)?.replace(/\/+$/, "");
	if (url === undefined) return undefined;
	return /^https?:\/\/[^/]/.test(url) ? url : v.fail(path, "must be an http or https URL");
}

/**
 * `on` (the default, true) or `off` (false). A YAML 1.1 reader turns those words into booleans, so true and false
 * work too.
 */
export function readOnOff(v: Validator, path: string, raw: unknown): boolean {
	if (raw === undefined || raw === true) return true;
	if (raw === false) return false;
	return (v.oneOf(path, raw, ["on", "off"]) ?? "on") === "on";
}
