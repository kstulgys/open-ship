# Locals and Nested Policies

## Locals and use

`locals` at the top of the Policy names parts of a Rule that several Rules share. A local can hold `paths`, `if`, `verdict`, `override` and `advisory`. A Rule copies them with `use`, a list of at most 8 local names, each with `@` before it. A key that the Rule writes itself wins over the key of a local. Two locals in one `use` must not hold the same key. A Rule that uses a local that does not exist makes the Policy unusable.

```yaml
locals:
  payments_review:
    verdict:
      open_ship: comments
      seats: [{ count: 1, from: ["acme/payments", "!pr/authors"] }]
rules:
  - purpose: Payments code needs a payments owner
    paths: ["src/payments/**"]
    use: ["@payments_review"]
  - purpose: Billing code needs a payments owner
    paths: ["src/billing/**"]
    use: ["@payments_review"]
```

## Nested Policies

A Nested Policy is a Policy in `.open-ship/approvals.yml` (or `.open-ship/approvals.yaml`) of a folder below the Repo root, for example `services/billing/.open-ship/approvals.yml`. With it, the team that owns a folder writes the Rules for that folder. Open Ship reads Nested Policies only in a Repo that has a root Policy or the Default Policy, and only from the default branch.

```yaml
# services/billing/.open-ship/approvals.yml
version: 1
mode: enforce
rules:
  - purpose: Billing code needs a payments owner
    paths: ["src/**"]               # matches services/billing/src/**
    use: ["@payments_review"]       # a local of the root Policy
```

```yaml
# .open-ship/approvals.yml, the root Policy
  - purpose: Migrations need a person who did not write them, in every folder
    paths: ["**/migrations/**"]
    nested: inherit
    verdict:
      open_ship: comments
      seats: [{ count: 1, from: [humans, "!pr/authors"] }]
```

- For each changed file, Open Ship starts at the folder of the file and goes up to the Repo root. The first Policy with a Rule that applies to the file decides for it, and each Rule of that Policy that applies counts. A Rule with no `verdict` (only `advisory`) does not decide.
- A Rule of a Policy above the Policy that decides counts for the file only with `nested: inherit`. Write `nested` on a Rule, or at the top of a Policy for each of its Rules. The default is `overwrite`: the nearer Policy replaces the Rule.
- The paths of a Nested Policy are relative to its folder. In the example, `src/**` matches `services/billing/src/charge.ts`. A file outside the folder never matches.
- Each Policy has its own `mode`. When a Policy in Enforce mode holds a changed file, the Check is in Enforce mode. The root Policy holds every file, and a Nested Policy the files in its folder. In an Enforce mode Check, a Policy in Observe mode counts nowhere: its Rules do not decide and do not apply, its `nested: inherit` Rules included. A file that only Policies in Observe mode cover is then not covered. When each Policy that holds a changed file is in Observe mode, the Check is in Observe mode.
- A Nested Policy can use the locals of each Policy above it. A local of the nearer Policy wins over a local with the same name above it. The paths in a local are relative to the folder of the Policy that uses it.
- `run` applies to the custom Classifiers of the Rules in its own Policy. Classifier definitions are always in `.open-ship/classifiers/` at the Repo root.
- The Classifier calls of a Rule merge their inputs only when the Rule can count for a changed file. With `run: parallel`, only the calls of these Rules start at once. A higher Rule cannot count for a file when a nearer Rule surely applies to the file. A Rule surely applies when it has a `verdict` and no `if`. A Rule with `nested: inherit` keeps its calls under a nearer Policy. A nearer Rule with an `if` does not take a file away. The higher Rule then keeps its calls, so that its runs do not start late when that `if` is false. See [Classifier inputs](classifiers.md#classifier-inputs).
- One "Open Ship Approvals" Check covers the whole pull request. Its summary names the Nested Policy of each Rule that applies.
- Each Nested Policy is a protected file. A pull request that changes a Nested Policy gets the comment that lists the errors of the new file, as for the root Policy, and the Check fails with the title "This change breaks a policy file" until the errors are fixed.
- A change to a Policy can remove a local that a Nested Policy below it uses. So a pull request that changes the root Policy or a Nested Policy also checks the Nested Policies below it that the pull request does not change. Open Ship lists the files of the head commit to find them, and reads each of them. Each one that uses a local that it does not write itself is checked with the locals at the head commit. Its errors go in the same comment, each one after the name of its file, and the Check fails with "This change breaks a policy file". When GitHub cannot list every file of the head commit (a very large Repo), the Check fails with that same title.
- Open Ship looks for a Policy file in each folder above a changed file. A pull request that changes files in many folders makes more GitHub API calls.
