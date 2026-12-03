// Fixture states of the shell (the top bar), where a state of the shell does not belong to one page.
import { layout } from "../../src/dashboard/pages/layout.ts";
import { GITHUB, PROXY } from "./data.ts";
import type { Fixture } from "./fixture.ts";

/** A home URL of the Instance (`dashboard.home_url`): the organization in the top bar links to it. */
const HOME_URL = "https://example.com/orgs/pexx-me";

export const fixtures: readonly Fixture[] = [
	{
		page: "layout",
		state: "organization with a home URL",
		html: () => layout({ ...GITHUB, homeUrl: HOME_URL }, { title: "Pull requests", nav: "pulls", body: "" }),
	},
	{
		page: "layout",
		state: "proxy sign-in with a home URL",
		html: () => layout({ ...PROXY, organization: "pexx-me", homeUrl: HOME_URL }, { title: "Pull requests", nav: "pulls", body: "" }),
	},
];
