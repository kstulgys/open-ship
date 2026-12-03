// One comment that Open Ship keeps on a pull request, found by a marker in its text. Each write edits it in place, so
// a pull request gets one such comment, however often a Run writes it or resumes after a restart. A comment that
// Open Ship posts once and never edits, such as a tip or a Spend notice, goes through `postCommentOnce`.
import type { Forge, PullRequestRef } from "./forge.ts";

/**
 * Keep one comment that holds `marker` on a pull request, with the text `body` (which holds the marker too): post it
 * when there is none, or edit the one that exists when its text differs. `create: false` only edits a comment that
 * exists.
 */
export async function upsertMarkedComment(
	forge: Forge,
	pr: PullRequestRef,
	marker: string,
	body: string,
	options: { readonly create?: boolean } = {},
): Promise<void> {
	const existing = (await forge.listComments(pr)).find((c) => c.body.includes(marker));
	if (!existing) {
		if (options.create !== false) await forge.postComment(pr, body);
	} else if (existing.body !== body) await forge.editComment(pr.repo, existing.id, body);
}

/** Post `text` with `marker` under it on a pull request, unless a comment that holds `marker` is there. */
export async function postCommentOnce(
	forge: Pick<Forge, "listComments" | "postComment">,
	pr: PullRequestRef,
	marker: string,
	text: string,
): Promise<void> {
	if ((await forge.listComments(pr)).some((c) => c.body.includes(marker))) return;
	await forge.postComment(pr, `${text}\n\n${marker}`);
}
