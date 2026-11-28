// One comment that Open Ship keeps on a pull request, found by a marker in its text. Each write edits it in place, so
// a pull request gets one such comment, however often a Run writes it or resumes after a restart.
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
