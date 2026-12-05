// The Run kinds: the name of each kind of Run, as the Run list keeps it and as the dashboard and its URLs name it. The
// Instance program writes them and the dashboard pages read them, so both import them from this module. They are the
// names that 0.3 gave them.
export const RunKind = {
	review: "openship.review",
	steward: "openship.steward",
	approvals: "openship.approvals",
	classifier: "openship.classifier",
	policyChange: "openship.policy-change",
	repoConfigCheck: "openship.repo-config-check",
	mergeQueueStamp: "openship.merge-queue-stamp",
} as const;

/** One Run kind, such as `openship.review`. */
export type RunKind = (typeof RunKind)[keyof typeof RunKind];
