// The Repo config check: a Run that validates the Repo config that a pull request changes and lists the errors in
// one comment, which later pushes edit in place.
import { defineWorkflow, type DurableRuntime, type StartRunResult } from "../durable/durable.ts";
import { type Forge, type PullRequestRef, type RepoRef, shortSha } from "../forge/forge.ts";
import { upsertMarkedComment } from "../forge/marked-comment.ts";
import { errorText } from "../shared/errors.ts";
import { parseRepoConfig, REPO_CONFIG_PATH, type RepoConfigOptions } from "./repo-config.ts";

const MARKER = "<!-- open-ship-repo-config-check -->";

type CheckInput = { owner: string; repo: string; number: number; headSha: string };

export interface RepoConfigCheckRequest {
	readonly repo: RepoRef;
	readonly number: number;
	readonly headSha: string;
	readonly deliveryId: string;
}

/** `options`: what the Instance config adds to the check, such as the names of its Sandbox environments. */
export function createRepoConfigCheck(forge: Forge, options: RepoConfigOptions = {}) {
	const workflow = defineWorkflow<CheckInput, null>({
		name: "openship.repo-config-check",
		version: 1,
		start: "check",
		initial: () => null,
		// The check owns one comment, not a Check: a Forge error ends the Run with that comment, which says why.
		async fail(input, _state, _run, error) {
			const repo = { owner: input.owner, name: input.repo };
			const pr: PullRequestRef = { repo, number: input.number };
			await upsertMarkedComment(forge, pr, MARKER, failedComment(errorText(error), input.headSha));
		},
		steps: {
			async check(input) {
				const repo = { owner: input.owner, name: input.repo };
				const pr: PullRequestRef = { repo, number: input.number };
				const text = await forge.readFile(repo, REPO_CONFIG_PATH, input.headSha);
				if (text === undefined) return { done: true };
				const result = parseRepoConfig(text, options);
				// A valid Repo config gets no comment, but an earlier comment of errors says that it is valid now.
				if (!result.ok) await upsertMarkedComment(forge, pr, MARKER, errorComment(result.errors, input.headSha));
				else await upsertMarkedComment(forge, pr, MARKER, validComment(input.headSha), { create: false });
				return { done: true };
			},
		},
	});

	return {
		workflows: [workflow],
		start(runtime: DurableRuntime, request: RepoConfigCheckRequest): Promise<StartRunResult> {
			const { repo } = request;
			return runtime.startRun(workflow, {
				name: `${repo.owner}/${repo.name}#${request.number}/repo-config-check/${request.headSha}`,
				requestId: `${request.deliveryId}/repo-config-check`,
				input: { owner: repo.owner, repo: repo.name, number: request.number, headSha: request.headSha },
			});
		},
	};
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
