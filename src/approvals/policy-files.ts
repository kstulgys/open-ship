// Policy files: the root Policy and the Nested Policies of a Repo. Open Ship reads them from the default branch, with the
// Classifier definitions they read, and checks the ones that a pull request changes at its head commit. A change to a
// Policy also checks the Nested Policies below it, which can use its locals.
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
	usesInheritedLocal,
} from "./policy.ts";

const POLICY_COMMENT_MARKER = "<!-- open-ship-policy-check -->";

/**
 * The Policy files of a Repo as one Forge reads them. `defaultPolicy`: the Default Policy, which takes the place of
 * the root Policy in a Repo with no root Policy file.
 */
export function createPolicyFiles(forge: Forge, defaultPolicy?: PolicyFile) {
	/**
	 * The mode of a result after an error ended a Run: `enforce` when one of the `modes` is, or when Open Ship cannot
	 * read them. With no mode to read, the root Policy decides; with no root Policy that Open Ship can read, `enforce`.
	 */
	async function modeAfterError(
		repo: RepoRef,
		modes: (defaultBranch: string, root: PolicyFile) => Promise<readonly PolicyMode[]>,
	): Promise<PolicyMode> {
		try {
			const defaultBranch = await forge.getDefaultBranch(repo);
			const root = await readPolicy(forge, repo, defaultBranch, defaultPolicy);
			if (root === undefined) return "enforce";
			const read = await modes(defaultBranch, root).catch(() => undefined);
			if (read === undefined) return "enforce";
			if (read.length === 0) return rawPolicyMode(root.text);
			return read.includes("enforce") ? "enforce" : "observe";
		} catch {
			return "enforce";
		}
	}

	/**
	 * The mode of the Approvals Check of a pull request, by the rule of the Check itself: `enforce` when a Policy in
	 * Enforce mode holds a changed file. Policy files that cannot all be used give `enforce` when one of them asks for
	 * it. When the diff cannot be read (a change too large to fetch), only the root Policy counts.
	 */
	async function pullRequestMode(ref: PullRequestRef, defaultBranch: string, root: PolicyFile): Promise<PolicyMode> {
		let files: DiffFile[];
		try {
			files = diffFiles(await forge.getPullRequestDiff(ref));
		} catch {
			return rawPolicyMode(root.text);
		}
		const policyFiles = await readPolicyFiles(forge, ref.repo, defaultBranch, files, root);
		const parsed = parsePolicies(policyFiles);
		return parsed.ok ? policiesMode(parsed.policies, files) : rawMode(policyFiles);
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
		const above = (await Promise.all(aboveFolders.map((f) => readPolicyAbove(ref.repo, f, headSha)))).filter((f) => f !== undefined);
		const reaching = inheritedLocals([...above, ...read]);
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
	 * Repo with a root Policy.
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
			if ((await readPolicy(forge, repo, headSha, defaultPolicy)) === undefined) return [];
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

		const root = !policyPaths.has("") && !changedFolders.includes("") ? [defaultPolicy!] : [];
		const reaching = inheritedLocals([...root, ...changed, ...aboveFolders.map(fileOf).filter((f) => f !== undefined), ...files]);
		const errors: string[] = [];
		for (const file of files) {
			if (!usesInheritedLocal(file.text)) continue;
			const parsed = parsePolicy(file.text, reaching(file.folder));
			const own = parsed.ok ? classifierReadErrors(parsed.policy, await loadClassifiers(repo, [parsed.policy], headSha)) : parsed.errors;
			errors.push(...own.map((e) => `In \`${file.path}\`: ${e}`));
		}
		return errors;
	}

	/** The Policy file of a folder above a changed Policy, at a ref. The Default Policy stands in for a missing root Policy. */
	async function readPolicyAbove(repo: RepoRef, folder: string, ref: string): Promise<PolicyFile | undefined> {
		const found = await readPolicyIn(forge, repo, folder, ref);
		return found ?? (folder === "" ? defaultPolicy : undefined);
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

	return { loadClassifiers, checkChangedPolicyFiles, pullRequestMode, modeAfterError };
}

/**
 * The `path` of the Default Policy: the Policy that the Instance config (`default_policy`) gives to each Repo with no
 * root Policy file.
 */
export const DEFAULT_POLICY_PATH = "default_policy";

/** The Default Policy as a root Policy file, from its YAML text. */
export function defaultPolicyFile(text: string): PolicyFile {
	return { folder: "", path: DEFAULT_POLICY_PATH, text };
}

/**
 * The root Policy at a ref: `.open-ship/approvals.yml`, or `.open-ship/approvals.yaml` when the first does not exist.
 * With neither file, the Default Policy (`defaultPolicy`), if the Instance config gives one.
 */
export async function readPolicy(forge: Forge, repo: RepoRef, ref: string, defaultPolicy?: PolicyFile): Promise<PolicyFile | undefined> {
	return (await readPolicyIn(forge, repo, "", ref)) ?? defaultPolicy;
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
export async function readPolicyFiles(forge: Forge, repo: RepoRef, ref: string, files: readonly DiffFile[], root: PolicyFile): Promise<PolicyFile[]> {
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
export function rawMode(files: readonly PolicyFile[]): PolicyMode {
	return files.some((f) => rawPolicyMode(f.text) === "enforce") ? "enforce" : "observe";
}

/** The first Policy that reads a Classifier it cannot read, with its errors; `undefined` when there is none. */
export function classifierErrors(policies: readonly PlacedPolicy[], loaded: ReadonlyMap<string, LoadedClassifier>): { path: string; errors: string[] } | undefined {
	for (const placed of policies) {
		const errors = classifierReadErrors(placed.policy, loaded);
		if (errors.length > 0) return { path: placed.path, errors };
	}
	return undefined;
}
