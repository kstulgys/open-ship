// The Repo config check: it validates the Repo config that a pull request changes and lists the errors in one comment,
// which later pushes edit in place. The `RepoConfigCheck` policy (src/program/repo-runs.ts) runs it for each head
// commit that changes the Repo config.
import { type Forge, type PullRequestRef, type RepoRef, shortSha } from "../forge/forge.ts";
import { upsertMarkedComment } from "../forge/marked-comment.ts";
import { errorText } from "../shared/errors.ts";
import { parseRepoConfig, REPO_CONFIG_PATH, type RepoConfigOptions } from "./repo-config.ts";

const MARKER = "<!-- open-ship-repo-config-check -->";

export interface RepoConfigCheckRequest {
	readonly repo: RepoRef;
	readonly number: number;
	readonly headSha: string;
	readonly deliveryId: string;
}

/**
 * Check the Repo config of a pull request at its head commit, and keep its comment: the errors, or that the Repo config
 * is valid now when an earlier comment listed errors. `options`: what the Instance config adds to the check, such as the
 * names of its Sandbox environments. A Forge error throws.
 */
export async function checkRepoConfig(forge: Forge, pr: PullRequestRef, headSha: string, options: RepoConfigOptions = {}): Promise<void> {
	const text = await forge.readFile(pr.repo, REPO_CONFIG_PATH, headSha);
	if (text === undefined) return;
	const result = parseRepoConfig(text, options);
	// A valid Repo config gets no comment, but an earlier comment of errors says that it is valid now.
	if (!result.ok) await upsertMarkedComment(forge, pr, MARKER, errorComment(result.errors, headSha));
	else await upsertMarkedComment(forge, pr, MARKER, validComment(headSha), { create: false });
}

/** The check owns one comment, not a Check: a Forge error ends the check with that comment, which says why. */
export async function reportCheckFailure(forge: Forge, pr: PullRequestRef, headSha: string, error: unknown): Promise<void> {
	await upsertMarkedComment(forge, pr, MARKER, failedComment(errorText(error), headSha));
}

function errorComment(errors: readonly string[], headSha: string): string {
	const count = errors.length === 1 ? "1 error" : `${errors.length} errors`;
	return [
		`**Open Ship**: \`${REPO_CONFIG_PATH}\` in this pull request has ${count} (at ${shortSha(headSha)}). Open Ship keeps using the Repo config on the base branch until a valid one is merged.`,
		"",
		...errors.map((e) => `- ${e}`),
		"",
		MARKER,
	].join("\n");
}

function failedComment(error: string, headSha: string): string {
	return [
		`**Open Ship**: Repo config check did not finish: ${error}`,
		"",
		`Open Ship could not check \`${REPO_CONFIG_PATH}\` in this pull request (at ${shortSha(headSha)}). Push a commit to check it again. Open Ship keeps using the Repo config on the base branch until a valid one is merged.`,
		"",
		MARKER,
	].join("\n");
}

function validComment(headSha: string): string {
	return `**Open Ship**: \`${REPO_CONFIG_PATH}\` in this pull request is valid (at ${shortSha(headSha)}).\n\n${MARKER}`;
}
