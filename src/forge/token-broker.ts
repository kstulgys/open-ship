// The client of a GitHub token broker (ADR 0008): a Control plane that holds the GitHub App and gives this Instance
// installation tokens for its own installation. The protocol is in docs/hosting/token-broker.md.
import type { TokenBrokerSettings } from "../instance-config/instance-config.ts";
import { ForgeAccessError, withoutSecrets } from "../shared/errors.ts";

/** A token is used until one minute before it expires, as Octokit does with the installation tokens of a GitHub App. */
export const TOKEN_EXPIRY_MARGIN_MS = 60_000;

export interface TokenBroker {
	/** The slug of the GitHub App. The App writes as `<slug>[bot]`. */
	appSlug(): Promise<string>;
	/**
	 * An installation token for the installation of a Repo, or of an organization or user when `repo` is absent. Throws
	 * `ForgeAccessError` when the broker refuses or does not answer.
	 */
	token(owner: string, repo?: string): Promise<string>;
}

type Token = { readonly value: string; readonly expiresAt: number };

export function createTokenBroker(settings: TokenBrokerSettings, options: { readonly now?: () => number } = {}): TokenBroker {
	const now = options.now ?? Date.now;
	/** The installation of each Repo or account (`owner/repo` or `owner`, in lower case) that the broker named. */
	const installations = new Map<string, number>();
	/** The newest token of each installation. */
	const tokens = new Map<number, Token>();
	/** The token request in flight for each Repo or account, so that calls at the same time share one request. */
	const pending = new Map<string, Promise<string>>();

	async function call(path: string, what: string, init: RequestInit = {}): Promise<unknown> {
		let response: Response;
		try {
			response = await fetch(`${settings.url}${path}`, {
				...init,
				headers: { ...init.headers, authorization: `Bearer ${settings.token}`, accept: "application/json" },
			});
		} catch (error) {
			throw new ForgeAccessError(`GitHub token broker: no ${what}`, `the broker did not answer: ${(error as Error).message}`);
		}
		const text = await response.text();
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			body = undefined;
		}
		if (!response.ok) {
			const message = typeof (body as { message?: unknown })?.message === "string" ? (body as { message: string }).message : response.statusText;
			throw new ForgeAccessError(`GitHub token broker: no ${what}`, withoutSecrets(`${response.status} ${message}`.trim()));
		}
		if (body === undefined) throw new ForgeAccessError(`GitHub token broker: no ${what}`, "the answer is not JSON");
		return body;
	}

	const fresh = (token: Token | undefined): token is Token => token !== undefined && now() < token.expiresAt - TOKEN_EXPIRY_MARGIN_MS;

	return {
		async appSlug() {
			const body = (await call("/app", "app")) as { slug?: unknown };
			if (typeof body.slug !== "string" || body.slug === "") throw new ForgeAccessError("GitHub token broker: no app", "the answer has no slug");
			return body.slug;
		},

		async token(owner, repo) {
			const key = (repo === undefined ? owner : `${owner}/${repo}`).toLowerCase();
			const installation = installations.get(key);
			const known = installation === undefined ? undefined : tokens.get(installation);
			if (fresh(known)) return known.value;
			let request = pending.get(key);
			if (!request) {
				request = newToken(owner, repo, key).finally(() => pending.delete(key));
				pending.set(key, request);
			}
			return request;
		},
	};

	async function newToken(owner: string, repo: string | undefined, key: string): Promise<string> {
			const what = `token for ${repo === undefined ? owner : `${owner}/${repo}`}`;
			const body = (await call("/installation-token", what, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(repo === undefined ? { owner } : { owner, repo }),
			})) as { installation_id?: unknown; token?: unknown; expires_at?: unknown };
			const expiresAt = typeof body.expires_at === "string" ? Date.parse(body.expires_at) : Number.NaN;
			if (typeof body.installation_id !== "number" || typeof body.token !== "string" || body.token === "" || Number.isNaN(expiresAt)) {
				throw new ForgeAccessError(`GitHub token broker: no ${what}`, "the answer lacks installation_id, token or expires_at");
			}
			installations.set(key, body.installation_id);
			tokens.set(body.installation_id, { value: body.token, expiresAt });
			return body.token;
	}
}
