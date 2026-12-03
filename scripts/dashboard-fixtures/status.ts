// Fixture states of the status screens: the sign-in and error pages.
import {
	membershipNotConfirmedPage,
	notFoundPage,
	notMemberPage,
	notSignedInPage,
	signedOutPage,
	signInFailedPage,
} from "../../src/dashboard/pages/status.ts";
import type { Fixture } from "./fixture.ts";

export const fixtures: readonly Fixture[] = [
	{ page: "status", state: "sign-in failed", html: () => signInFailedPage("GitHub refused the sign-in code.") },
	{ page: "status", state: "not a member", html: () => notMemberPage("mallory", "pexx-me") },
	{ page: "status", state: "membership not confirmed", html: () => membershipNotConfirmedPage("kstulgys", "pexx-me") },
	{ page: "status", state: "signed out", html: () => signedOutPage() },
	{
		page: "status",
		state: "not signed in",
		html: () => notSignedInPage("This dashboard takes the sign-in from the proxy in front of it. Open the dashboard through that proxy."),
	},
	{
		page: "status",
		state: "not signed in with a home URL",
		html: () =>
			notSignedInPage(
				"This dashboard takes the sign-in from the proxy in front of it. Open the dashboard through that proxy.",
				"https://example.com/orgs/pexx-me",
			),
	},
	{ page: "status", state: "not found", html: () => notFoundPage() },
];
