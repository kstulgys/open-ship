// Candidate findings and Findings: merging duplicates, ranking by Severity, and the text Open Ship posts.
import { createHash } from "node:crypto";
import { shortSha } from "../forge/forge.ts";

export const SEVERITIES = ["important", "nit", "pre_existing"] as const;
export type Severity = (typeof SEVERITIES)[number];

const MARKER: Readonly<Record<Severity, string>> = { important: "🔴", nit: "🟡", pre_existing: "🟣" };
/** The name of each Severity, as people read it. */
export const SEVERITY_LABELS: Readonly<Record<Severity, string>> = { important: "Important", nit: "Nit", pre_existing: "Pre-existing" };

/** What one Lens reports. */
export type LensFinding = { path: string; line: number; severity: Severity; body: string };

/** A problem one or more Lenses reported, before verification. */
export type Candidate = LensFinding & { lenses: string[] };

/**
 * A Candidate finding that verification did not disprove. `inline` is false when no diff line can carry it.
 * `earlierThread` names the open thread of an earlier Review that already carries the same Finding.
 */
export type Finding = LensFinding & { inline: boolean; earlierThread?: string; id?: string };

/** A Finding ID as people write it in a Command: `f-` and 8 hex characters. */
export const FINDING_ID = /^f-[0-9a-f]{8}$/;

/**
 * The ID of a Finding that a Review Run reports: a hash of the Run name and the Finding. The same Run gives the same
 * Finding the same ID again, also when it runs a step again after a restart.
 */
export function findingId(runName: string, finding: LensFinding): string {
	const text = JSON.stringify([runName, finding.path, finding.line, finding.severity, finding.body]);
	return `f-${createHash("sha256").update(text).digest("hex").slice(0, 8)}`;
}

/** The hidden line that marks an inline comment as an Open Ship Finding, so a later Review finds its thread. */
export const FINDING_MARKER = "<!-- open-ship-finding -->";

/**
 * The first line of a Finding comment: the Severity marker and name, then the Finding ID when the comment has one, then
 * the Classifier that posted it, for a Finding of a Classifier.
 */
const FINDING_HEAD = /^\S+ \*\*(Important|Nit|Pre-existing)\*\*(?: `(f-[0-9a-f]{8})`)?(?: · Classifier `repo\/[a-z0-9_]{1,64}`)?/u;

/** The hidden line that marks a Finding as one that a custom Classifier posted with its `findings` tool, not a Review. */
const CLASSIFIER_FINDING = /\n?<!-- open-ship-classifier-finding: ([a-z0-9_]{1,64}) -->/;

function classifierFindingMarker(name: string): string {
	return `<!-- open-ship-classifier-finding: ${name} -->`;
}

/**
 * What the first comment of a Finding thread says. `id` is undefined for a comment that a Review posted before IDs.
 * `classifier`: the name of the custom Classifier that posted the Finding; undefined for a Finding of a Review.
 */
export type FindingComment = { severity: Severity; id: string | undefined; text: string; classifier?: string };

/** Read a Finding comment that a Review posted; undefined when the comment is not one. */
export function parseFindingComment(body: string): FindingComment | undefined {
	if (!body.includes(FINDING_MARKER)) return undefined;
	const head = FINDING_HEAD.exec(body);
	if (!head) return undefined;
	const severity = SEVERITIES.find((s) => SEVERITY_LABELS[s] === head[1])!;
	const classifier = CLASSIFIER_FINDING.exec(body)?.[1];
	const text = body.slice(head[0].length).replace(FINDING_MARKER, "").replace(CLASSIFIER_FINDING, "").trim();
	return { severity, id: head[2], text, ...(classifier !== undefined && { classifier }) };
}

/** Whether a review comment is an inline Important Finding that a Review posted (not one of a Classifier). */
export function isImportantFindingComment(body: string): boolean {
	return (
		body.includes(FINDING_MARKER) &&
		!CLASSIFIER_FINDING.test(body) &&
		body.startsWith(`${MARKER.important} **${SEVERITY_LABELS.important}**`)
	);
}

/** Whether a review comment is a Finding that a custom Classifier posted. */
export function isClassifierFindingComment(body: string): boolean {
	return body.includes(FINDING_MARKER) && CLASSIFIER_FINDING.test(body);
}

export type SeverityCounts = { important: number; nit: number; pre_existing: number };

function rank(severity: Severity): number {
	return SEVERITIES.indexOf(severity);
}

/**
 * Merge Candidate findings that point at the same line of the same file into one. The most severe report wins and
 * keeps its text; the merged Candidate lists every Lens that reported it.
 */
export function mergeDuplicates(reports: readonly { lens: string; findings: readonly LensFinding[] }[]): Candidate[] {
	const byLine = new Map<string, Candidate>();
	for (const { lens, findings } of reports) {
		for (const f of findings) {
			const key = `${f.path}:${f.line}`;
			const found = byLine.get(key);
			if (!found) {
				byLine.set(key, { path: f.path, line: f.line, severity: f.severity, body: f.body, lenses: [lens] });
				continue;
			}
			if (!found.lenses.includes(lens)) found.lenses.push(lens);
			if (rank(f.severity) < rank(found.severity)) {
				found.severity = f.severity;
				found.body = f.body;
			}
		}
	}
	return [...byLine.values()];
}

/** How many lines apart two Candidate findings of different Lenses can be and still describe one problem. */
const NEARBY_LINES = 5;

/**
 * The indexes of the Candidate findings before `index` that are in the same file within a few lines of it and that
 * other Lenses reported. The verifier of the Candidate finding at `index` decides if one of them is the same problem.
 */
export function nearbyCandidates(candidates: readonly Candidate[], index: number): number[] {
	const candidate = candidates[index]!;
	const nearby: number[] = [];
	for (let i = 0; i < index; i++) {
		const other = candidates[i]!;
		if (other.path !== candidate.path || Math.abs(other.line - candidate.line) > NEARBY_LINES) continue;
		if (other.lenses.some((lens) => candidate.lenses.includes(lens))) continue;
		nearby.push(i);
	}
	return nearby;
}

/**
 * Merge each kept Finding into the earlier kept Finding that its verifier named as the same problem. `kept[i]` is
 * undefined for a Candidate finding that was dropped; `sameAs[i]` is the index of an earlier Candidate finding. The
 * most severe Finding of a merge wins. A Finding whose named Candidate finding was dropped stays.
 */
export function mergeSameProblems(kept: readonly (Finding | undefined)[], sameAs: readonly (number | undefined)[]): Finding[] {
	const merged = [...kept];
	const into = new Map<number, number>();
	merged.forEach((finding, index) => {
		const named = sameAs[index];
		if (finding === undefined || named === undefined || named >= index) return;
		const target = into.get(named) ?? named;
		const found = merged[target];
		if (found === undefined) return;
		if (rank(finding.severity) < rank(found.severity)) merged[target] = finding;
		merged[index] = undefined;
		into.set(index, target);
	});
	return merged.filter((f) => f !== undefined);
}

/** Sort Findings by Severity (Important first), then by file and line. */
export function sortFindings<T extends LensFinding>(findings: readonly T[]): T[] {
	return [...findings].sort(
		(a, b) => rank(a.severity) - rank(b.severity) || a.path.localeCompare(b.path) || a.line - b.line,
	);
}

export function countBySeverity(findings: readonly LensFinding[]): SeverityCounts {
	const counts: SeverityCounts = { important: 0, nit: 0, pre_existing: 0 };
	for (const f of findings) counts[f.severity]++;
	return counts;
}

function plural(n: number): string {
	return n === 1 ? "1 finding" : `${n} findings`;
}

function breakdown(counts: SeverityCounts): string {
	return SEVERITIES.filter((s) => counts[s] > 0)
		.map((s) => `${counts[s]} ${SEVERITY_LABELS[s]}`)
		.join(", ");
}

function firstLine(body: string): string {
	return body.trim().split("\n")[0]!;
}

/** The Severity marker and name of a Finding, then its ID. */
function findingHead(finding: LensFinding & { id?: string }): string {
	return `${MARKER[finding.severity]} **${SEVERITY_LABELS[finding.severity]}**${finding.id === undefined ? "" : ` \`${finding.id}\``}`;
}

/**
 * The body of an inline comment: the Severity marker and the Finding ID, then the Finding. `classifier`: the name of the
 * custom Classifier that posts the Finding, which the head line shows and a hidden line marks.
 */
export function inlineComment(finding: LensFinding & { id?: string }, classifier?: string): string {
	if (classifier === undefined) return `${findingHead(finding)}\n\n${finding.body.trim()}\n\n${FINDING_MARKER}`;
	return `${findingHead(finding)} · Classifier \`repo/${classifier}\`\n\n${finding.body.trim()}\n\n${FINDING_MARKER}\n${classifierFindingMarker(classifier)}`;
}

/** The review body: a summary line, then every Finding that no diff line can carry. */
export function reviewBody(findings: readonly Finding[], headSha: string, notes: readonly string[] = []): string {
	const commit = shortSha(headSha);
	if (findings.length === 0) return withNotes(`**Open Ship Review**: no findings in ${commit}.`, notes);
	const counts = countBySeverity(findings);
	const outside = findings.filter((f) => !f.inline);
	const earlier = findings.filter((f) => f.earlierThread !== undefined).length;
	const parts = [
		`**Open Ship Review**: ${plural(findings.length)} in ${commit} (${breakdown(counts)}).` +
			(outside.length < findings.length ? " Findings on lines of the diff are inline comments." : "") +
			(earlier > 0 ? ` ${earlier === 1 ? "1 of them is" : `${earlier} of them are`} still open in a thread of an earlier Review.` : ""),
	];
	if (outside.length > 0) {
		parts.push("### Findings outside the diff");
		for (const f of outside) {
			parts.push(`${findingHead(f)} \`${f.path}:${f.line}\`\n\n${f.body.trim()}`);
		}
	}
	return withNotes(parts.join("\n\n"), notes);
}

/** Text with a "Notes" section that lists what the Review left out, such as Review instructions over a size limit. */
function withNotes(text: string, notes: readonly string[]): string {
	if (notes.length === 0) return text;
	return `${text}\n\n### Notes\n\n${notes.map((n) => `- ${n}`).join("\n")}`;
}

const FINDINGS_LINE = /<!-- open-ship-findings: (\[.*?\]) -->/;

/** A Finding of a Review as the Check lists it: its ID and Severity. */
export type ListedFinding = { id: string; severity: Severity };

/** The hidden line of the Check details that lists the ID and Severity of each Finding, for Approvals to read. */
function findingsLine(findings: readonly Finding[]): string {
	const listed = findings.filter((f) => f.id !== undefined).map((f) => ({ id: f.id, severity: f.severity }));
	return `<!-- open-ship-findings: ${JSON.stringify(listed)} -->`;
}

/** The Findings that the Check details list; undefined for a Check of a Review that listed none (one from before IDs). */
export function readFindingsLine(text: string): ListedFinding[] | undefined {
	const line = FINDINGS_LINE.exec(text);
	if (!line) return undefined;
	try {
		const listed = JSON.parse(line[1]!) as unknown;
		if (!Array.isArray(listed)) return undefined;
		return listed.filter(
			(f): f is ListedFinding =>
				typeof f === "object" && f !== null && typeof f.id === "string" && FINDING_ID.test(f.id) && SEVERITIES.includes(f.severity),
		);
	} catch {
		return undefined;
	}
}

/** The last line of the Check details: the Severity counts, for CI workflows to read. */
export function severityLine(counts: SeverityCounts): string {
	return `<!-- open-ship-severity: ${JSON.stringify(counts)} -->`;
}

const SEVERITY_LINE = /<!-- open-ship-severity: (\{.*?\}) -->/;

/**
 * The Severity counts of the Severity line of the Check details. Undefined when the Check has no Severity line, or one
 * that does not parse: a Review with no result writes no Severity line.
 */
export function readSeverityLine(text: string): SeverityCounts | undefined {
	const line = SEVERITY_LINE.exec(text);
	if (!line) return undefined;
	let counts: { important?: unknown; nit?: unknown; pre_existing?: unknown } | null;
	try {
		counts = JSON.parse(line[1]!) as typeof counts;
	} catch {
		return undefined;
	}
	if (!Number.isInteger(counts?.important)) return undefined;
	const count = (n: unknown) => (Number.isInteger(n) ? (n as number) : 0);
	return { important: counts!.important as number, nit: count(counts!.nit), pre_existing: count(counts!.pre_existing) };
}

/**
 * The Check title and details. `null` Findings means the Review has no result, so the Severity line is left out.
 * `payerLine` says who paid for the Review; it goes before the Severity line. `errors`: with `null` Findings, why no
 * Lens gave a result; with Findings, why verifiers gave no verdict.
 */
export function checkOutput(
	findings: readonly Finding[] | null,
	headSha: string,
	notes: readonly string[] = [],
	payerLine?: string,
	errors: readonly string[] = [],
): { title: string; summary: string } {
	const paid = payerLine === undefined ? "" : `\n\n${payerLine}`;
	if (findings === null) {
		const why = errors.length === 0 ? "" : `\n\nThe model call failed:\n\n${errors.map((e) => `- ${e}`).join("\n")}`;
		return {
			title: "Review did not finish",
			summary: `${withNotes(`No Lens gave a result, so Open Ship posted no Findings for this commit.${why}`, notes)}${paid}`,
		};
	}
	const counts = countBySeverity(findings);
	const commit = shortSha(headSha);
	// With no Findings left, no Candidate finding was kept, so the paragraph says only that a verifier failed.
	const unverifiedText = (lead: string) =>
		errors.length === 0 ? "" : `\n\n${lead} The model call failed:\n\n${errors.map((e) => `- ${e}`).join("\n")}`;
	if (findings.length === 0) {
		const unverified = unverifiedText("A verifier gave no verdict.");
		return {
			title: "No findings",
			summary: `${withNotes(`Open Ship found no problems in ${commit}.${unverified}`, notes)}${paid}\n\n${findingsLine(findings)}\n${severityLine(counts)}`,
		};
	}
	const parts = [`Open Ship found ${plural(findings.length)} in ${commit}.`];
	for (const severity of SEVERITIES) {
		const group = findings.filter((f) => f.severity === severity);
		if (group.length === 0) continue;
		const items = group.map((f) => `- \`${f.path}:${f.line}\` ${firstLine(f.body)}`).join("\n");
		parts.push(`### ${MARKER[severity]} ${SEVERITY_LABELS[severity]} (${group.length})\n\n${items}`);
	}
	const unverified = unverifiedText("A verifier gave no verdict, so Open Ship kept the Candidate finding that it did not verify.");
	const text = withNotes(`${parts.join("\n\n")}${unverified}`, notes);
	const title = plural(findings.length);
	return { title: `${title[0]!.toUpperCase()}${title.slice(1)}: ${breakdown(counts)}`, summary: `${text}${paid}\n\n${findingsLine(findings)}\n${severityLine(counts)}` };
}
