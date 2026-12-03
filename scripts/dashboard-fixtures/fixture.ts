// One fixture page: a page of the dashboard in one state, rendered with fixture data.
export interface Fixture {
	/** The page, as the name of its module in src/dashboard/pages/ (for example "pull-requests"). */
	readonly page: string;
	/** The state of the page, in a few words (for example "empty"). */
	readonly state: string;
	readonly html: () => string;
}
