// The status screens of the dashboard: the sign-in and error pages. Each has a title, one sentence and at most one
// button, in the status layout.
import { statusPage } from "./layout.ts";
import { escapeHtml } from "./parts.ts";

/** The GitHub sign-in failed; `reason` is a sentence that says why. */
export function signInFailedPage(reason: string): string {
	return statusPage({
		title: "Sign-in failed",
		description: `${escapeHtml(reason)} Sign in again.`,
		icon: "circle-alert",
		tone: "error",
		action: { label: "Sign in again", href: "/auth/login", icon: "log-in" },
	});
}

/** The person signed in with GitHub, but is not a member of the organization. */
export function notMemberPage(login: string, organization: string): string {
	return statusPage({
		title: "Not a member",
		description: `${escapeHtml(login)} is not a member of the ${escapeHtml(organization)} organization, so this dashboard does not let you in.`,
		icon: "user-x",
		tone: "error",
		action: { label: "Sign in again", href: "/auth/login", icon: "log-in" },
	});
}

/** GitHub did not answer the membership check: the person is not a member, or the GitHub App is not installed. */
export function membershipNotConfirmedPage(login: string, organization: string): string {
	const who = escapeHtml(login);
	const org = escapeHtml(organization);
	return statusPage({
		title: "Membership not confirmed",
		description: `GitHub did not confirm that ${who} is a member of the ${org} organization. Either ${who} is not a member, or the GitHub App of this Instance is not installed on the ${org} organization. An organization owner can install the app on ${org}.`,
		icon: "circle-help",
		tone: "error",
		action: { label: "Sign in again", href: "/auth/login", icon: "log-in" },
	});
}

export function signedOutPage(): string {
	return statusPage({
		title: "Signed out",
		description: "You are signed out of this dashboard.",
		icon: "log-out",
		action: { label: "Sign in again", href: "/auth/login", icon: "log-in" },
	});
}

/**
 * Proxy sign-in: the request has no valid sign-in header. `message` says where to open the dashboard. With the home URL
 * of the Instance, one button goes back to it.
 */
export function notSignedInPage(message: string, homeUrl?: string): string {
	return statusPage({
		title: "Not signed in",
		description: escapeHtml(message),
		icon: "lock",
		...(homeUrl !== undefined && { action: { label: "Go back", href: homeUrl, icon: "arrow-left" } }),
	});
}

/** The page does not exist, or it belongs to a Repo that the person cannot read. */
export function notFoundPage(): string {
	return statusPage({
		title: "Not found",
		description: "There is nothing here, or you cannot read the Repo it belongs to.",
		icon: "search",
		action: { label: "Go to Pull requests", href: "/", icon: "arrow-left" },
	});
}
