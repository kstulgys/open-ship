// GitHub sign-in for the dashboard: the OAuth web flow of the GitHub App. The user's token is used once, to read the
// login and the organization membership, and is not kept.
import { Octokit } from "@octokit/rest";
import type { GitHubSettings } from "../instance-config/instance-config.ts";
import type { ForgeSignIn } from "./forge.ts";

export function createGitHubSignIn(github: Pick<GitHubSettings, "baseUrl">): ForgeSignIn {
	const apiUrl = (github.baseUrl ?? "https://api.github.com").replace(/\/+$/, "");
	// GitHub Enterprise Server serves the API under /api/v3 and the OAuth pages at the root of the same host.
	const webUrl = github.baseUrl ? new URL(github.baseUrl).origin : "https://github.com";
	return {
		authorizeUrl({ clientId, state, redirectUri }) {
			const query = new URLSearchParams({ client_id: clientId, state, redirect_uri: redirectUri });
			return `${webUrl}/login/oauth/authorize?${query}`;
		},
		async signIn({ clientId, clientSecret, code, redirectUri, organization }) {
			const response = await fetch(`${webUrl}/login/oauth/access_token`, {
				method: "POST",
				headers: { accept: "application/json", "content-type": "application/json" },
				body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri }),
			});
			if (!response.ok) throw new Error(`GitHub answered ${response.status} to the OAuth code exchange`);
			const data = (await response.json()) as { access_token?: string };
			if (!data.access_token) return undefined;
			const octokit = new Octokit({ auth: data.access_token, baseUrl: apiUrl });
			const { data: user } = await octokit.rest.users.getAuthenticated();
			// The user token of a GitHub App reads only the organizations where the app is installed. Elsewhere GitHub answers
			// 403 or 404, the same as for a person who is not a member, so Open Ship cannot tell the two apart.
			try {
				const { data: membership } = await octokit.rest.orgs.getMembershipForAuthenticatedUser({ org: organization });
				return { login: user.login, membership: membership.state === "active" ? "member" : "not-member" };
			} catch (error) {
				const status = (error as { status?: number }).status;
				if (status !== 403 && status !== 404) throw error;
				return { login: user.login, membership: "unconfirmed" };
			}
		},
	};
}
