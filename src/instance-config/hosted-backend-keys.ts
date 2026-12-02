// The readers of the account keys of the hosted Sandbox backends: `sandbox.remote`.
// The definition of each backend (src/sandbox/backends.ts) calls its reader and gives the variable of its secret. This
// module imports only the validator, so the definitions can import it with no cycle at run time.
import type { RemoteSandboxSettings } from "./instance-config.ts";
import { isRaw, type Raw, readUrl, type Validator } from "./validator.ts";

/** The variable that holds the bearer token of the Sandbox service when `sandbox.remote.token_env` names none. */
export const DEFAULT_REMOTE_SANDBOX_TOKEN_ENV = "REMOTE_SANDBOX_TOKEN";

/** The account keys of a hosted backend (`sandbox.remote`), on that backend. */
function readAccount(v: Validator, sandbox: Raw, owner: "remote", keys: readonly string[]): Raw {
	return v.object(`sandbox.${owner}`, sandbox[owner] ?? {}, keys) ?? {};
}

/**
 * The variable that `sandbox.<owner>.<key>` names in the raw config, or `fallback`, with what it holds. The config can
 * name it on any backend, so it is read with no check: the reader of the chosen backend checks its own keys.
 */
function secretName(sandbox: Raw, owner: string, key: string, fallback: string, what: string): [name: string, what: string][] {
	const account = isRaw(sandbox[owner]) ? sandbox[owner] : {};
	const name = account[key] ?? fallback;
	return typeof name === "string" && name !== "" ? [[name, what]] : [];
}

/** `sandbox.remote`: the URL of the Sandbox service and its bearer token. Both must be set on the `remote` backend. */
export function readRemote(v: Validator, sandbox: Raw): RemoteSandboxSettings | undefined {
	const remote = readAccount(v, sandbox, "remote", ["url", "token_env"]);
	const token = v.secret("sandbox.remote.token_env", remote.token_env ?? DEFAULT_REMOTE_SANDBOX_TOKEN_ENV);
	const url = readUrl(v, "sandbox.remote.url", remote.url, "is required on the remote backend: the base URL of the Sandbox service");
	return token && url !== undefined ? { url, tokenEnv: token.env, token: token.value } : undefined;
}

/**
 * The variable of the token of the Sandbox service. It can start and read every Sandbox of the Instance, so it stays out
 * of each one.
 */
export function remoteSecretNames(sandbox: Raw): [name: string, what: string][] {
	return secretName(sandbox, "remote", "token_env", DEFAULT_REMOTE_SANDBOX_TOKEN_ENV, "the remote Sandbox token");
}
