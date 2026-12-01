// Governing Policies: the Policies that apply to a pull request. They are the root Policy (or the Default Policy) and the
// Nested Policies in the folders above its changed files, read from the default branch, with the Classifier
// definitions they read. Each reader of Policies goes through this module, so the order of the reads and the rules of
// the mode live in one place. The module also checks the Policy files that a pull request changes at its head commit.
// A change to a Policy also checks the Nested Policies below it, which can use its locals.
import { type DiffFile, diffFiles } from "../forge/diff.ts";
import { type Forge, type PullRequestRef, type RepoRef, shortSha } from "../forge/forge.ts";
import { upsertMarkedComment } from "../forge/marked-comment.ts";
import { REPO_CLASSIFIER_PREFIX } from "./conditions.ts";
import { classifierOfPath, classifierReadErrors, type LoadedClassifier, loadClassifier } from "./classifiers.ts";
import type { PullRequestFacts } from "./evaluate.ts";
import { policiesMode } from "./rule-reach.ts";
import {
	foldersAbove,
	inFolder,
	inheritedLocals,
	type PlacedPolicy,
	parsePolicies,
	parsePolicy,
	type Policy,
	type PolicyFile,
	policyFolder,
	type PolicyMode,
	policyPathIn,
	POLICY_PATHS,
	policyClassifiers,
	policyFilesBytes,
	policyFilesLimitError,
	rawPolicyMode,
	readsCodeReview,
	usesInheritedLocal,
} from "./policy.ts";

const POLICY_COMMENT_MARKER = "<!-- open-ship-policy-check -->";

/**
 * The Governing Policies of a pull request, by kind. Each kind except `none` carries the root Policy and the mode of the
 * Approvals Check.
 * - `none`: the Repo has no root Policy file and the Instance config gives no Default Policy.
 * - `unread`: Open Ship cannot read the diff, for example of a change too large to fetch. The mode is the root mode.
 * - `unusable`: a Policy file does not parse, or a Policy reads a Classifier that Open Ship cannot read. `path` and
 *   `errors` name the first Policy that cannot be used.
 * - `usable`: the parsed Policies with their folders, and the custom Classifiers that they read. `readsReview` says
 *   whether a Rule of one of them calls `open-ship/code_review` (see `readsCodeReview`).
 */
export type GoverningPolicies =
	| { readonly kind: "none" }
	| { readonly kind: "unread"; readonly root: PolicyFile; readonly mode: PolicyMode }
	| {
			readonly kind: "unusable";
			readonly root: PolicyFile;
			readonly mode: PolicyMode;
			readonly path: string;
			readonly errors: readonly string[];
	  }
	| {
			readonly kind: "usable";
			readonly root: PolicyFile;
			readonly policies: readonly PlacedPolicy[];
			readonly loaded: ReadonlyMap<string, LoadedClassifier>;
			readonly mode: PolicyMode;
			readonly readsReview: boolean;
	  };

/** What the caller of `read` already has, so that the module does not ask the Forge for it again. */
export interface KnownFacts {
	/** The default branch of the Repo. */
	readonly defaultBranch?: string;
	/**
	 * The diff of the pull request. With it, the answer is never `unread`. `null`: the caller could not fetch the diff, so
	 * the answer is `unread` in a Repo with a Policy, and the module does not fetch the diff again.
	 */
	readonly diff?: string | null;
}

/** The Governing Policies module as `createGoverningPolicies` makes it. */
export type GoverningPoliciesModule = ReturnType<typeof createGoverningPolicies>;

/** The Policy files up to the parse: the diff could not be read, the files do not parse, or the parsed Policies. */
type ParsedPolicyFiles =
	| { readonly kind: "unread" }
	| { readonly kind: "unparsed"; readonly mode: PolicyMode; readonly path: string; readonly errors: readonly string[] }
	| { readonly kind: "parsed"; readonly mode: PolicyMode; readonly policies: readonly PlacedPolicy[] };

/**
 * The Governing Policies of pull requests as one Forge reads them. `defaultPolicy`: the Default Policy, which takes the
 * place of the root Policy in a Repo with no root Policy file. Each read of the root Policy goes through `rootPolicy`,
 * so no reader can leave out the Default Policy.
 */
export function createGoverningPolicies(forge: Forge, defaultPolicy?: PolicyFile | undefined) {
	/**
	 * The root Policy at a ref: `.open-ship/approvals.yml`, or `.open-ship/approvals.yaml` when the first does not exist.
	 * With neither file, the Default Policy, if the Instance config gives one.
	 */
	async function rootPolicy(repo: RepoRef, ref: string): Promise<PolicyFile | undefined> {
		return (await readPolicyIn(forge, repo, "", ref)) ?? defaultPolicy;
	}

	/** The Default Policy, as the root of the Policy files `files` when none of them is a root Policy file. */
	function rootInPlaceOf(files: readonly PolicyFile[]): PolicyFile[] {
		return defaultPolicy !== undefined && !files.some((f) => f.folder === "") ? [defaultPolicy] : [];
	}

	/**
	 * Read and parse the Policy files of a pull request on the default branch: the root Policy and the Nested Policies
	 * above its changed files. Without `diff`, fetch it once. Parsed Policies give the mode of the Rule reach rule; Policy
	 * files that do not parse give `enforce` when one of them asks for it. A `diff` of `null` gives `unread`.
	 */
	async function parsePolicyFiles(ref: PullRequestRef, defaultBranch: string, root: PolicyFile, diff?: string | null): Promise<ParsedPolicyFiles> {
		if (diff === null) return { kind: "unread" };
		let text = diff;
		if (text === undefined) {
			try {
				text = await forge.getPullRequestDiff(ref);
			} catch {
				return { kind: "unread" };
			}
		}
		const changed = diffFiles(text);
		const files = await readPolicyFiles(forge, ref.repo, defaultBranch, changed, root);
		const parsed = parsePolicies(files);
		if (!parsed.ok) return { kind: "unparsed", mode: rawMode(files), path: parsed.path, errors: parsed.errors };
		return { kind: "parsed", mode: policiesMode(parsed.policies, changed), policies: parsed.policies };
	}

	/**
	 * The Governing Policies of a pull request, with the custom Classifiers that they read. `known` gives what the caller
	 * already has: without the default branch or the diff, the module asks the Forge once for each.
	 */
	async function read(ref: PullRequestRef, known: KnownFacts & { readonly diff: string }): Promise<Exclude<GoverningPolicies, { kind: "unread" }>>;
	async function read(ref: PullRequestRef, known?: KnownFacts): Promise<GoverningPolicies>;
	async function read(ref: PullRequestRef, known: KnownFacts = {}): Promise<GoverningPolicies> {
		const defaultBranch = known.defaultBranch ?? (await forge.getDefaultBranch(ref.repo));
		const root = await rootPolicy(ref.repo, defaultBranch);
		if (root === undefined) return { kind: "none" };
		const parsed = await parsePolicyFiles(ref, defaultBranch, root, known.diff);
		if (parsed.kind === "unread") return { kind: "unread", root, mode: rootMode(root) };
		const { mode } = parsed;
		if (parsed.kind === "unparsed") return { kind: "unusable", root, mode, path: parsed.path, errors: parsed.errors };
		const loaded = await loadClassifiers(ref.repo, parsed.policies.map((p) => p.policy), defaultBranch);
		// A Classifier that Open Ship cannot read does not change the mode: the parsed Policies give it.
		const unusable = classifierErrors(parsed.policies, loaded);
		if (unusable) return { kind: "unusable", root, mode, path: unusable.path, errors: unusable.errors };
		const readsReview = parsed.policies.some((p) => readsCodeReview(p.policy));
		return { kind: "usable", root, policies: parsed.policies, loaded, mode, readsReview };
	}

	/**
	 * The mode of the Approvals Check of a pull request under the root Policy `root`, by the rule of the Check itself.
	 * It stops after the parse and reads no Classifier definition. When the diff cannot be read (a change too large to
	 * fetch), only the root Policy counts.
	 */
	async function mode(ref: PullRequestRef, defaultBranch: string, root: PolicyFile): Promise<PolicyMode> {
		const parsed = await parsePolicyFiles(ref, defaultBranch, root);
		return parsed.kind === "unread" ? rootMode(root) : parsed.mode;
	}

	/**
	 * The mode of a result after an error ended a Run of the pull requests that `numbers` lists: one for an Approvals Run,
	 * the pull requests of a merge group for the Merge queue stamp. `enforce` when one of them is in Enforce mode, or when
	 * a read fails. With no pull request, the root Policy decides; with no root Policy, `enforce`. The module calls
	 * `numbers` itself, so a failed read of the list also gives `enforce`, and a Repo with no root Policy reads no list.
	 */
	async function modeAfterError(repo: RepoRef, numbers: () => Promise<readonly number[]>): Promise<PolicyMode> {
		try {
			const defaultBranch = await forge.getDefaultBranch(repo);
			const root = await rootPolicy(repo, defaultBranch);
			if (root === undefined) return "enforce";
			const listed = await numbers();
			const modes = await Promise.all(listed.map((number) => mode({ repo, number }, defaultBranch, root)));
			if (modes.length === 0) return rootMode(root);
			return modes.includes("enforce") ? "enforce" : "observe";
		} catch {
			return "enforce";
		}
	}

	/** Read the custom Classifiers that the Policies read, at a ref. */
	async function loadClassifiers(repo: RepoRef, policies: readonly Policy[], ref: string): Promise<Map<string, LoadedClassifier>> {
		const names = [...new Set(policies.flatMap(policyClassifiers))];
		const loaded = await Promise.all(names.map((name) => loadClassifier(forge, repo, name.slice(REPO_CLASSIFIER_PREFIX.length), ref)));
		return new Map(names.map((name, i) => [name, loaded[i]!]));
	}

	/**
	 * Validate the policy files that a pull request changes (the Policy and Classifier definitions) at its head commit,
	 * and comment on their errors. Returns the errors.
	 */
	async function checkChangedPolicyFiles(ref: PullRequestRef, headSha: string, files: PullRequestFacts["files"]): Promise<string[]> {
		const paths = files.flatMap((f) => [f.path, f.oldPath]);
		const changed: string[] = [];
		const errors: string[] = [];
		// The root Policy and each Nested Policy that the pull request changes, the root first. A Nested Policy is read
		// with the locals of the Policies above it at the head commit.
		const folders = [...new Set(paths.map(policyFolder).filter((f) => f !== undefined))].sort((a, b) => a.length - b.length);
		const read: PolicyFile[] = [];
		for (const folder of folders) {
			const found = await readPolicyIn(forge, ref.repo, folder, headSha);
			if (found === undefined) continue;
			changed.push(found.path);
			read.push(found);
		}
		const aboveFolders = [...new Set(folders.flatMap(foldersAbove))].filter((f) => !folders.includes(f));
		const above = (await Promise.all(aboveFolders.map((f) => readPolicyIn(forge, ref.repo, f, headSha)))).filter((f) => f !== undefined);
		// With no root Policy file at the head commit, the Default Policy gives its locals after the merge.
		const reaching = inheritedLocals([...rootInPlaceOf([...above, ...read]), ...above, ...read]);
		/** The changed Policies with errors: the locals that they give to the Policies below them are not known. */
		const broken: string[] = [];
		for (const found of read) {
			// A Policy below a changed Policy with errors cannot get its locals; its own errors come after that fix.
			if (isBelowAny(found.folder, broken) && usesInheritedLocal(found.text)) continue;
			const parsed = parsePolicy(found.text, reaching(found.folder));
			if (!parsed.ok) broken.push(found.folder);
			const own = parsed.ok ? classifierReadErrors(parsed.policy, await loadClassifiers(ref.repo, [parsed.policy], headSha)) : parsed.errors;
			errors.push(...(found.folder === "" ? own : own.map((e) => `In \`${found.path}\`: ${e}`)));
		}
		const below = await checkPoliciesBelow(ref.repo, headSha, folders, read, broken);
		errors.push(...below);
		// A deleted Policy is named when the Nested Policies below it break.
		if (below.length > 0 && changed.length === 0) changed.push(...new Set(paths.filter((p) => policyFolder(p) !== undefined)));
		const names = [...new Set(paths.map(classifierOfPath).filter((n) => n !== undefined))];
		for (const name of names) {
			const loaded = await loadClassifier(forge, ref.repo, name, headSha);
			if (loaded.kind === "missing") continue;
			changed.push(`.open-ship/classifiers/${name}/`);
			if (loaded.kind === "invalid") errors.push(...loaded.errors);
		}
		if (changed.length > 0) await commentOnPolicy(ref, headSha, changed, errors);
		return errors;
	}

	/**
	 * Validate the unchanged Nested Policies below the changed Policies (`changedFolders`) at the head commit, and return
	 * their errors. A change to a Policy can remove a local that a Nested Policy below it uses, so each Nested Policy
	 * below that uses a local it does not write itself is validated with the locals at the head commit. Nested Policies
	 * below a changed Policy with errors (`broken`) are left out: their locals are not known. The limits on Policy files
	 * count the changed Policy files (`changed`) and the Nested Policies below them. Nested Policies count only in a
	 * Repo with a root Policy file or a Default Policy.
	 */
	async function checkPoliciesBelow(
		repo: RepoRef,
		headSha: string,
		changedFolders: readonly string[],
		changed: readonly PolicyFile[],
		broken: readonly string[],
	): Promise<string[]> {
		if (changedFolders.length === 0) return [];
		const listed = await forge.listFiles(repo, headSha);
		if (listed === undefined) {
			if ((await rootPolicy(repo, headSha)) === undefined) return [];
			return ["Policy files: Open Ship cannot list every file at the head commit, so it cannot check the Nested Policies below the changed Policy files"];
		}
		const policyPaths = policyPathsOf(listed);
		if (!policyPaths.has("") && defaultPolicy === undefined) return [];
		const isBelow = (folder: string) => changedFolders.some((c) => c !== folder && inFolder(c, `${folder}/x`) !== undefined);
		const folders = [...policyPaths.keys()].filter((f) => !changedFolders.includes(f) && isBelow(f) && !isBelowAny(f, broken)).sort();
		if (folders.length === 0) return [];
		const tooMany = policyFilesLimitError(changed.length + folders.length);
		if (tooMany !== undefined) return [tooMany];

		// The Nested Policies below, and the unchanged Policies above them that give them locals. The listing names each
		// file, so each is one read.
		const aboveFolders = [...new Set(folders.flatMap(foldersAbove))].filter((f) => policyPaths.has(f) && !changedFolders.includes(f));
		const queue = [...new Set([...aboveFolders, ...folders])];
		const texts = new Map<string, string | undefined>();
		const worker = async () => {
			for (let folder = queue.shift(); folder !== undefined; folder = queue.shift()) {
				texts.set(folder, await forge.readFile(repo, policyPaths.get(folder)!, headSha));
			}
		};
		await Promise.all(Array.from({ length: POLICY_READS_AT_ONCE }, worker));
		const fileOf = (folder: string): PolicyFile | undefined => {
			const text = texts.get(folder);
			return text === undefined ? undefined : { folder, path: policyPaths.get(folder)!, text };
		};
		const files = folders.map(fileOf).filter((f) => f !== undefined);
		const tooLarge = policyFilesLimitError(changed.length + files.length, policyFilesBytes([...changed, ...files]));
		if (tooLarge !== undefined) return [tooLarge];

		const unchanged = aboveFolders.map(fileOf).filter((f) => f !== undefined);
		// With no root Policy file at the head commit, also when the pull request deletes it, the Default Policy gives its
		// locals after the merge.
		const reaching = inheritedLocals([...rootInPlaceOf([...changed, ...unchanged]), ...changed, ...unchanged, ...files]);
		const errors: string[] = [];
		for (const file of files) {
			if (!usesInheritedLocal(file.text)) continue;
			const parsed = parsePolicy(file.text, reaching(file.folder));
			const own = parsed.ok ? classifierReadErrors(parsed.policy, await loadClassifiers(repo, [parsed.policy], headSha)) : parsed.errors;
			errors.push(...own.map((e) => `In \`${file.path}\`: ${e}`));
		}
		return errors;
	}

	/**
	 * List the errors of the policy files that a pull request changes, in one comment that later pushes edit in place.
	 * The comment lists at most `MAX_LISTED` files and errors, and says how many more there are.
	 */
	async function commentOnPolicy(ref: PullRequestRef, headSha: string, changed: readonly string[], errors: readonly string[]): Promise<void> {
		const short = shortSha(headSha);
		const names = listedText(changed.map((p) => `\`${p}\``), "file").join(", ");
		const one = changed.length === 1;
		if (errors.length > 0) {
			const count = errors.length === 1 ? "1 error" : `${errors.length} errors`;
			const body = [
				`**Open Ship**: ${names} in this pull request ${one ? "has" : "have"} ${count} (at ${short}). The policy files on the default branch stay in force until valid ones are merged.`,
				"",
				...listedText(errors, "error").map((e) => `- ${e}`),
				"",
				POLICY_COMMENT_MARKER,
			].join("\n");
			await upsertMarkedComment(forge, ref, POLICY_COMMENT_MARKER, body);
			return;
		}
		// Valid files get no comment, but an earlier comment of errors says that they are valid now.
		const body = `**Open Ship**: ${names} in this pull request ${one ? "is" : "are"} valid (at ${short}).\n\n${POLICY_COMMENT_MARKER}`;
		await upsertMarkedComment(forge, ref, POLICY_COMMENT_MARKER, body, { create: false });
	}

	return { read, mode, modeAfterError, rootPolicy, checkChangedPolicyFiles };
}

/** The Policy file of a folder at a ref (`""` is the Repo root), with the same two names as the root Policy. */
async function readPolicyIn(forge: Forge, repo: RepoRef, folder: string, ref: string): Promise<PolicyFile | undefined> {
	for (const name of POLICY_PATHS) {
		const path = policyPathIn(folder, name);
		const text = await forge.readFile(repo, path, ref);
		if (text !== undefined) return { folder, path, text };
	}
	return undefined;
}

/** The mode that the root Policy `root` asks for, read from its text also when it does not parse. */
export function rootMode(root: PolicyFile): PolicyMode {
	return rawPolicyMode(root.text);
}

/** The most files and errors that the Policy errors comment lists, so that it stays far below GitHub's comment size. */
const MAX_LISTED = { items: 50, characters: 40_000 };

/** The first items of a list that fit in `MAX_LISTED`, and then "and N more <noun>s" when some are left out. */
function listedText(items: readonly string[], noun: string): string[] {
	const listed: string[] = [];
	let characters = 0;
	for (const item of items) {
		if (listed.length === MAX_LISTED.items || characters + item.length > MAX_LISTED.characters) break;
		listed.push(item);
		characters += item.length;
	}
	const more = items.length - listed.length;
	return more === 0 ? listed : [...listed, `and ${more} more ${noun}${more === 1 ? "" : "s"}`];
}

/** Whether `folder` is below one of `folders`. */
function isBelowAny(folder: string, folders: readonly string[]): boolean {
	return folders.some((f) => f !== folder && inFolder(f, `${folder}/x`) !== undefined);
}

/**
 * The Policy file of each folder in a listing of the files at a ref, by folder. `.open-ship/approvals.yml` wins over
 * `.open-ship/approvals.yaml`, as when Open Ship reads a folder. A folder in a `.open-ship` folder holds no Policy.
 */
function policyPathsOf(listed: readonly string[]): Map<string, string> {
	const paths = new Map<string, string>();
	for (const path of listed) {
		const folder = policyFolder(path);
		if (folder === undefined || folder.split("/").includes(".open-ship")) continue;
		if (!paths.has(folder) || path.endsWith(POLICY_PATHS[0])) paths.set(folder, path);
	}
	return paths;
}

/** How many Policy files Open Ship reads from the Forge at the same time. */
const POLICY_READS_AT_ONCE = 8;

/**
 * The Policy files that hold the changed files, at a ref: the root Policy (`root`) and the Nested Policy of each
 * folder above a changed file. There is no listing of the Repo's files, so Open Ship reads the Policy file names in
 * each such folder. A folder in a `.open-ship` folder holds no Policy.
 */
async function readPolicyFiles(forge: Forge, repo: RepoRef, ref: string, files: readonly DiffFile[], root: PolicyFile): Promise<PolicyFile[]> {
	const folders = new Set<string>();
	for (const path of files.flatMap((f) => [f.path, f.oldPath])) {
		const parts = path.split("/").slice(0, -1);
		for (let i = 1; i <= parts.length && parts[i - 1] !== ".open-ship"; i++) folders.add(parts.slice(0, i).join("/"));
	}
	const queue = [...folders].sort();
	const found: PolicyFile[] = [];
	const worker = async () => {
		for (let folder = queue.shift(); folder !== undefined; folder = queue.shift()) {
			const file = await readPolicyIn(forge, repo, folder, ref);
			if (file) found.push(file);
		}
	};
	await Promise.all(Array.from({ length: POLICY_READS_AT_ONCE }, worker));
	return [root, ...found.sort((a, b) => a.folder.localeCompare(b.folder))];
}

/** The mode of Policy files that cannot all be used: `enforce` when one of them asks for it. */
function rawMode(files: readonly PolicyFile[]): PolicyMode {
	return files.some((f) => rawPolicyMode(f.text) === "enforce") ? "enforce" : "observe";
}

/** The first Policy that reads a Classifier it cannot read, with its errors; `undefined` when there is none. */
function classifierErrors(policies: readonly PlacedPolicy[], loaded: ReadonlyMap<string, LoadedClassifier>): { path: string; errors: string[] } | undefined {
	for (const placed of policies) {
		const errors = classifierReadErrors(placed.policy, loaded);
		if (errors.length > 0) return { path: placed.path, errors };
	}
	return undefined;
}