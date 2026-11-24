// The Steward: it fixes a pull request in a Sandbox and asks the Instance to push. In this version a Steward session
// fixes the failing checks of one head commit, then ends. Waiting across events arrives in a later ticket.
//
// The Sandbox never holds the Forge token (ADR 0003). The push tool runs on the Instance: it takes the Sandbox commits
// as a git bundle, checks them in a host mirror, and pushes them to the head branch only, as a fast-forward.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import {
	defineAgentOutput,
	defineHostTool,
	defineWorkflow,
	type DurableRuntime,
	type Json,
	type RunContext,
	type StartRunResult,
} from "../durable/durable.ts";
import {
	canWrite,
	type CheckFailure,
	type Forge,
	type PullRequest,
	type PullRequestRef,
	PushRejected,
	type RepoRef,
	repoFullName,
} from "../forge/forge.ts";
import { git, isAncestor, isFullSha } from "../git/git.ts";
import type { SandboxBackend } from "../sandbox/sandbox.ts";

export interface StewardRequest {
	readonly pr: PullRequestRef;
	/** The webhook delivery that asked for the session. */
	readonly deliveryId: string;
}

export type StewardRequestResult = StartRunResult | "refused";

export interface StewardEngine {
	readonly workflows: readonly ReturnType<typeof defineWorkflow<any, any>>[];
	readonly outputs: readonly ReturnType<typeof defineAgentOutput<any>>[];
	readonly tools: readonly ReturnType<typeof defineHostTool<any>>[];
	/** Start a Steward session on a pull request, or post a tip comment that says why the Steward will not work on it. */
	request(runtime: DurableRuntime, request: StewardRequest): Promise<StewardRequestResult>;
}

/** Each comment the Steward posts ends with a marker, so a Run that resumes edits nothing twice. */
const MARKER = "open-ship-steward";
/** The end of each failing check log that the Steward reads. */
const LOG_TAIL_CHARS = 20_000;

type StewardInput = {
	owner: string;
	repo: string;
	number: number;
	title: string;
	headRef: string;
	headSha: string;
	/** The base branch, where the Repo config with the Spend limits is read. Runs from before ticket 06 lack it. */
	baseRef?: string;
};

type StewardState = {
	failures: { name: string; summary: string; log: string }[] | null;
	summary: string | null;
};

/** What the push tool reads and updates: the pull request and the head commit that the next push builds on. */
type StewardScope = {
	owner: string;
	repo: string;
	number: number;
	headRef: string;
	headSha: string;
	sandboxId: string;
	runName: string;
};

const StewardDone = defineAgentOutput<{ summary: string }>({
	name: "finish_steward",
	description: "End the Steward work. Call it once, after you pushed your fix or decided that you cannot fix the failure.",
	parameters: obj({
		summary: str({ description: "What you found and what you changed, or why you changed nothing, in a few sentences" }),
	}),
});

const STEWARD_INSTRUCTIONS = `You are the Open Ship Steward. You keep one pull request green: you fix the checks that fail on it.

Your working folder is a git checkout of the pull request head branch. Use read, edit, write and bash to find and fix the cause of each failure. Fix a failure only when its cause is in code that this pull request touches. Make small, specific changes. Do not change unrelated code, tests that are correct, or the CI configuration to hide a failure.

When your fix is ready, call push with a short commit message. The push tool commits your changes and pushes them to the pull request head branch. It is the only way to push: the checkout has no Forge credentials. It pushes only to the head branch, and it refuses force-pushes, tag pushes and pushes to any other branch. You cannot approve or merge the pull request.

At the end, call finish_steward once with a short summary.`;

export function stewardRunName(repo: RepoRef, number: number, headSha: string): string {
	return `${repo.owner}/${repo.name}#${number}/steward/${headSha}`;
}

export function createStewardEngine(options: {
	readonly forge: Forge;
	readonly sandboxes: SandboxBackend;
	readonly dataDir: string;
}): StewardEngine {
	const { forge, sandboxes } = options;
	const mirrorOf = (sandboxId: string) => join(options.dataDir, "steward", `${sandboxId}.git`);

	/** The Sandbox and the host mirror for a session, made again when a restart or a crash lost them. */
	async function ensureWorkspace(input: StewardInput, sandboxId: string): Promise<void> {
		const repo = { owner: input.owner, name: input.repo };
		const mirror = mirrorOf(sandboxId);
		const sandbox = await sandboxes.open(sandboxId);
		if (sandbox && (await git(["rev-parse", "--verify", "-q", `${input.headSha}^{commit}`], { cwd: mirror }).catch(() => ""))) {
			return;
		}
		const bundle = await forge.exportBranch(repo, input.headRef, input.headSha);
		await mkdir(mirror, { recursive: true });
		await git(["init", "-q", "--bare"], { cwd: mirror });
		await withFile(mirror, bundle, (file) =>
			git(["fetch", "-q", "--no-tags", file, "+refs/open-ship/*:refs/open-ship/*"], { cwd: mirror }),
		);
		await sandboxes.create({ id: sandboxId, bundle, branch: input.headRef, sha: input.headSha });
	}

	const push = defineHostTool<{ message?: string; branch?: string; force?: boolean; tag?: string }>({
		name: "push",
		description:
			"Commit every change in your working folder with `message`, then push your new commits to the pull request head branch. The Instance does the push; you have no credentials. It refuses other branches, force-pushes and tags.",
		parameters: obj({
			message: opt(str({ description: "Commit message for uncommitted changes" })),
			branch: opt(str({ description: "Leave it out: the only allowed branch is the pull request head branch" })),
			force: opt(bool({ description: "Leave it out: force-pushes are refused" })),
			tag: opt(str({ description: "Leave it out: tag pushes are refused" })),
		}),
		async execute(args, call) {
			const scope = call.scope as StewardScope;
			if (args.force) throw new Error("Refused: the Steward never force-pushes. Add new commits on top of the head branch.");
			if (args.tag) throw new Error("Refused: the Steward never pushes tags.");
			if (args.branch !== undefined && args.branch !== scope.headRef) {
				throw new Error(`Refused: the Steward pushes only to the pull request head branch \`${scope.headRef}\`.`);
			}
			const sandbox = await sandboxes.open(scope.sandboxId);
			if (!sandbox) throw new Error("The Sandbox is gone. Nothing was pushed.");
			await sandbox.commitAll(args.message?.trim() || "Fix failing checks");
			const bundle = await sandbox.exportCommits(scope.headSha);
			if (!bundle) return `Nothing to push: there are no new commits after ${scope.headSha}.`;

			// Check the commits on the host. The Sandbox's own answers are not trusted.
			const mirror = mirrorOf(scope.sandboxId);
			const newSha = await importBundle(mirror, bundle);
			if (newSha === scope.headSha) return `Nothing to push: there are no new commits after ${scope.headSha}.`;
			if (!(await isAncestor(scope.headSha, newSha, { cwd: mirror }))) {
				throw new Error(
					`Refused: this push would rewrite the history of \`${scope.headRef}\` (a force-push). Make new commits on top of ${scope.headSha} instead.`,
				);
			}
			const repo = { owner: scope.owner, name: scope.repo };
			const pr = { repo, number: scope.number };
			const commits = (await git(["log", "--format=%H%x09%s", `${scope.headSha}..${newSha}`], { cwd: mirror }))
				.split("\n")
				.filter(Boolean)
				.map((line) => {
					const [sha, subject = ""] = line.split("\t") as [string, string?];
					return { sha, subject };
				});
			const files = (await git(["diff", "--numstat", scope.headSha, newSha], { cwd: mirror })).split("\n").filter(Boolean);

			// A call that a restart cut off may have pushed already.
			if ((await forge.getPullRequest(pr)).headSha !== newSha) {
				try {
					await forge.pushCommits(repo, { branch: scope.headRef, bundle, oldSha: scope.headSha, newSha });
				} catch (error) {
					if (error instanceof PushRejected) throw new Error(`The Forge refused the push: ${error.message}`);
					throw error;
				}
			}
			const marker = `<!-- ${MARKER}: ${scope.runName} push ${newSha} -->`;
			if (!(await forge.listComments(pr)).some((c) => c.body.includes(marker))) {
				await forge.postComment(pr, `${pushComment(scope, commits, files, newSha)}\n\n${marker}`);
			}
			await call.update({ ...scope, headSha: newSha } satisfies StewardScope);
			return `Pushed ${commits.length} commit(s) to ${scope.headRef}. The head branch is now at ${newSha}.`;
		},
	});

	const session = defineWorkflow<StewardInput, StewardState>({
		name: "openship.steward",
		version: 1,
		start: "start",
		initial: () => ({ failures: null, summary: null }),
		spend: {
			account: (input) => ({
				agent: "steward",
				repo: `${input.owner}/${input.repo}`,
				pullRequest: input.number,
				...(input.baseRef !== undefined && { baseRef: input.baseRef }),
			}),
			free: ["start", "finish"],
			async stop(input, _state, run, message) {
				await postOnce(run, input, "spend", `**Open Ship Steward** stopped: ${message}`);
				await disposeWorkspace(run);
			},
		},
		steps: {
			async start(input, state, run) {
				const repo = { owner: input.owner, name: input.repo };
				const failures = await forge.listCheckFailures(repo, input.headSha);
				if (failures.length === 0) {
					await postOnce(run, input, "done", `**Open Ship Steward**: no check failed on ${input.headSha.slice(0, 7)}, so there is nothing to fix.`);
					return { done: true };
				}
				return { next: "fix", state: { ...state, failures: failures.map(tail) } };
			},

			async fix(input, state, run) {
				const sandboxId = sandboxIdOf(run.runName);
				await ensureWorkspace(input, sandboxId);
				const scope: StewardScope = {
					owner: input.owner,
					repo: input.repo,
					number: input.number,
					headRef: input.headRef,
					headSha: input.headSha,
					sandboxId,
					runName: run.runName,
				};
				const result = await run.agent("steward/fix", {
					role: "steward",
					instructions: STEWARD_INSTRUCTIONS,
					prompt: fixPrompt(input, state.failures ?? []),
					output: StewardDone,
					workspace: { sandboxId, scope: scope as unknown as Json },
					tools: [push],
					maxTurns: 60,
				});
				return { next: "finish", state: { ...state, summary: result?.summary ?? null } };
			},

			async finish(input, state, run) {
				const pr = { repo: { owner: input.owner, name: input.repo }, number: input.number };
				const pushed = (await forge.listComments(pr)).some((c) => c.body.includes(`<!-- ${MARKER}: ${run.runName} push `));
				if (!pushed) {
					const why = state.summary ?? "The Steward ended without a summary.";
					await postOnce(run, input, "done", `**Open Ship Steward** pushed no change.\n\n${why}`);
				}
				await disposeWorkspace(run);
				return { done: true };
			},
		},
	});

	async function disposeWorkspace(run: RunContext): Promise<void> {
		const sandboxId = sandboxIdOf(run.runName);
		run.releaseWorkspace(sandboxId);
		await (await sandboxes.open(sandboxId))?.dispose();
		await rm(mirrorOf(sandboxId), { recursive: true, force: true });
	}

	async function postOnce(run: RunContext, input: StewardInput, key: string, body: string): Promise<void> {
		const pr = { repo: { owner: input.owner, name: input.repo }, number: input.number };
		const marker = `<!-- ${MARKER}: ${run.runName} ${key} -->`;
		if ((await forge.listComments(pr)).some((c) => c.body.includes(marker))) return;
		await forge.postComment(pr, `${body}\n\n${marker}`);
	}

	return {
		workflows: [session],
		outputs: [StewardDone],
		tools: [push],
		async request(runtime, request) {
			const pull = await forge.getPullRequest(request.pr);
			const refusal = await refusalOf(forge, request.pr, pull);
			if (refusal !== undefined) {
				if (!(await runtime.claimRequest(request.deliveryId))) return "duplicate-request";
				await forge.postComment(request.pr, refusal);
				return "refused";
			}
			const { repo, number } = request.pr;
			return runtime.startRun(session, {
				name: stewardRunName(repo, number, pull.headSha),
				requestId: request.deliveryId,
				input: {
					owner: repo.owner,
					repo: repo.name,
					number,
					title: pull.title,
					headRef: pull.headRef,
					headSha: pull.headSha,
					baseRef: pull.baseRef,
				},
			});
		},
	};
}

/**
 * Why the Steward must not work on a pull request, as a tip comment; `undefined` when it may. The Steward pushes code,
 * so it refuses pull requests where outside text could steer it: forks, pull requests that bots open, and authors
 * without write access.
 */
async function refusalOf(forge: Forge, ref: PullRequestRef, pull: PullRequest): Promise<string | undefined> {
	const lead = "**Open Ship Steward** will not work on this pull request:";
	if (pull.headRepo.toLowerCase() !== repoFullName(ref.repo).toLowerCase()) {
		return `${lead} it comes from a fork. The Steward pushes only to branches in this repository. Push the fix by hand, or open the pull request from a branch here.`;
	}
	if (pull.authorIsBot) {
		return `${lead} a bot opened it. The Steward works only on pull requests that people open.`;
	}
	if (!canWrite(await forge.getPermission(ref.repo, pull.author))) {
		return `${lead} its author (\`${pull.author}\`) does not have write access to this repository.`;
	}
	return undefined;
}

function sandboxIdOf(runName: string): string {
	return `steward-${createHash("sha256").update(runName).digest("hex").slice(0, 24)}`;
}

function tail(failure: CheckFailure): { name: string; summary: string; log: string } {
	const log = failure.log.length > LOG_TAIL_CHARS ? failure.log.slice(-LOG_TAIL_CHARS) : failure.log;
	return { name: failure.name, summary: failure.summary, log };
}

function fixPrompt(input: StewardInput, failures: readonly { name: string; summary: string; log: string }[]): string {
	const parts = [
		`Pull request #${input.number}: ${input.title}`,
		`Head branch: ${input.headRef} at ${input.headSha}`,
		`\n${failures.length === 1 ? "This check fails" : "These checks fail"}:`,
	];
	for (const f of failures) parts.push(`\n## ${f.name}\n${f.summary}\n\nEnd of the log:\n\`\`\`\n${f.log}\n\`\`\``);
	return parts.join("\n");
}

/** Fetch a bundle into the host mirror and return the commit it brings as HEAD. Throws when it is not a valid push. */
async function importBundle(mirror: string, bundle: Uint8Array): Promise<string> {
	return withFile(mirror, bundle, async (file) => {
		let heads: string;
		try {
			heads = await git(["bundle", "list-heads", file], { cwd: mirror });
			await git(["bundle", "unbundle", file], { cwd: mirror });
		} catch {
			throw new Error("Refused: the commits are not on top of the pull request head branch.");
		}
		const head = heads
			.split("\n")
			.map((line) => line.split(" "))
			.find(([, ref]) => ref === "HEAD")?.[0];
		if (!head || !isFullSha(head)) throw new Error("Refused: the Sandbox gave no commit to push.");
		return head;
	});
}

async function withFile<T>(dir: string, bytes: Uint8Array, use: (file: string) => Promise<T>): Promise<T> {
	const folder = await mkdtemp(join(dir, "tmp-"));
	const file = join(folder, "data.bundle");
	try {
		await writeFile(file, bytes);
		return await use(file);
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
}

function pushComment(
	scope: StewardScope,
	commits: readonly { sha: string; subject: string }[],
	numstat: readonly string[],
	newSha: string,
): string {
	const count = commits.length === 1 ? "1 commit" : `${commits.length} commits`;
	const lines = [`**Open Ship Steward** pushed ${count} to \`${scope.headRef}\`:`, ""];
	for (const c of [...commits].reverse()) lines.push(`- ${c.sha.slice(0, 7)} ${c.subject}`);
	if (numstat.length > 0) {
		lines.push("", "Files changed:");
		for (const row of numstat) {
			const [added, removed, path] = row.split("\t");
			lines.push(`- \`${path}\` (+${added} -${removed})`);
		}
	}
	const revert =
		commits.length === 1 ? `git revert ${newSha}` : `git revert --no-edit ${scope.headSha}..${newSha}`;
	lines.push("", "To undo this push, run:", "", "```sh", revert, "```");
	return lines.join("\n");
}
