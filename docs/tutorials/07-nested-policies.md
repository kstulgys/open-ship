# 07: Let each team own its folder

In a monorepo, one root Policy for every folder means that one group of people writes every Rule. This tutorial gives the payments team of `acme` its own Rules for `src/billing/` in `acme/app`, in a Nested Policy. The Nested Policy copies a Local of the root Policy with `use`, so the `open-ship/code_review` override of tutorial 04 is in one place only. A root Rule with `nested: inherit` still counts in `src/billing/`, so a database migration there also waits on the platform team.

## Before you start

- The Policy in Enforce mode and the branch protection rule from [tutorial 04](04-approve-docs-gate-code.md).
- Two teams in the organization `acme` on GitHub, each with write access to `acme/app`: `acme/payments` owns `src/billing/`, and `acme/platform` owns the database migrations. Each team has a member who is not you. Open Ship reads the members of a team with the organization permission Members (read), which the GitHub App from [tutorial 01](01-first-review.md) has.

This tutorial takes the billing code of `acme/app` to be in `src/billing/`, and its database migrations to be in `src/billing/migrations/`. Change the folders and the team names to match your Repo and your organization.

## Steps

1. Push a branch that adds a Local and a Rule to the root Policy, and open a pull request. Add `locals` at the top level of `.open-ship/approvals.yml`, and add the Rule at the end of `rules`:

   ```yaml
   # .open-ship/approvals.yml (part): add locals at the top level, and add the Rule at the end of rules
   locals:
     clean_review:
       override:
         - if: "open-ship/code_review = pass"
           verdict: { open_ship: approves }
   rules:
     - purpose: Migrations need a platform owner who did not write them, in every folder
       paths: ["**/migrations/**"]
       nested: inherit
       verdict:
         open_ship: comments
         seats:
           - count: 1
             from: ["acme/platform", "!pr/authors"]
   ```

   The Local `clean_review` holds the override of the code Rule from tutorial 04. With it, Open Ship approves only when the Review of the head commit left no Important Finding open. A Nested Policy can use each Local of the Policies above it, so each team can add this override with `use: ["@clean_review"]`. The new Rule asks for one member of `acme/platform` who is not an author on each change in a `migrations` folder. By default (`nested: overwrite`), a Nested Policy replaces a root Rule in its folder. With `nested: inherit`, the Rule also counts in the folder of each Nested Policy.

   The Policy is a protected file. The pull request waits on one person who is not an author, and Open Ship never approves it (see [Protected files](../approvals.md#protected-files)). Ask the member of `acme/payments` to approve the pull request on GitHub, and merge it.

   **Done when:** `.open-ship/approvals.yml` on `main` has `clean_review` and the migrations Rule. The `Open Ship Review` Check of the pull request shows a result, and the pull request has no comment that starts with `` **Open Ship**: `.open-ship/approvals.yml` in this pull request has ``. When it has such a comment, fix each error that the comment lists, and push. The comment then says `` **Open Ship**: `.open-ship/approvals.yml` in this pull request is valid (at <sha>). ``

2. Push a branch that adds the Nested Policy of the payments team, and open a pull request:

   ```yaml
   # src/billing/.open-ship/approvals.yml
   version: 1
   mode: enforce
   rules:
     - purpose: Billing code needs a payments owner who did not write it, and Open Ship approves only after a clean Review
       paths: ["**"]
       verdict:
         open_ship: comments
         seats:
           - count: 1
             from: ["acme/payments", "!pr/authors"]
       use: ["@clean_review"]
   ```

   The paths of a Nested Policy are relative to its folder, so `**` matches each file in `src/billing/`. The Rule writes its own `verdict`: one Seat for a member of `acme/payments` who is not an author. `use: ["@clean_review"]` copies the `override` of the Local from the root Policy. Each Policy has its own `mode`. The Nested Policy is in Enforce mode, as the root Policy is. In an Enforce mode Check, a Nested Policy in Observe mode does not count.

   A Nested Policy is also a protected file. Ask the member of `acme/payments` to approve the pull request on GitHub, and merge it. Open Ship reads a Nested Policy only from the default branch, so it applies from the merge on.

   **Done when:** `src/billing/.open-ship/approvals.yml` is on `main`. The `Open Ship Review` Check of the pull request shows a result, and the pull request has no comment that starts with `` **Open Ship**: `src/billing/.open-ship/approvals.yml` in this pull request has ``. When it has such a comment, fix each error that the comment lists, and push. The comment then says `` **Open Ship**: `src/billing/.open-ship/approvals.yml` in this pull request is valid (at <sha>). `` When the error says that `@clean_review` is not a local, merge the pull request of step 1 first.

3. Push a branch that changes `src/billing/charge.ts`, and open a pull request that is not a draft. For this file, the Nested Policy decides, because it is the nearest Policy with a Rule that applies. The code Rule of the root Policy does not count here, because it has no `nested: inherit`. When your Repo config has `review.trigger: manual`, comment `@open-ship review` to start the Review.

   **Done when:** while the Review runs, the title of the `Open Ship Approvals` Check is `Waiting on open-ship/code_review`. When the Review ends, the title is `Waiting on human review from @acme/payments who is not an author (0/1)`. The Check summary has a line that starts with `` - **Billing code needs a payments owner who did not write it, and Open Ship approves only after a clean Review** (`src/billing/.open-ship/approvals.yml`) ``. It has no line for the code Rule of the root Policy.

4. Ask the member of `acme/payments` to approve the pull request on GitHub.

   **Done when:** the line of the billing Rule in the Check summary shows `Seats 1/1 (filled by @<login>)`. When `open-ship/code_review` is `pass`, the Check title is `Passed and approved by Open Ship`, and the pull request has an approving review from Open Ship. When `open-ship/code_review` is `fail`, the title is `Passed with no approval from Open Ship`.

5. Push a branch that adds `src/billing/migrations/002_add_refunds.sql`, and open a pull request that is not a draft. Two Rules apply to this file: the Rule of the Nested Policy, and the migrations Rule of the root Policy, because it has `nested: inherit`.

   **Done when:** when the Review ends, the title of the `Open Ship Approvals` Check is `Waiting on human review from @acme/payments who is not an author (0/2)`. The Check summary has the line of the billing Rule, and a line that starts with `- **Migrations need a platform owner who did not write them, in every folder**: Open Ship comments; Seats 0/1`.

6. Ask the member of `acme/payments` to approve the pull request on GitHub. Then ask the member of `acme/platform` to approve it.

   **Done when:** after the first approval, the Check title is `Waiting on human review from @acme/platform who is not an author (1/2)`. After the second approval, the title is `Passed with no approval from Open Ship`. The migrations Rule lets Open Ship only comment, so Open Ship does not approve, and the two approvals on GitHub let you merge.

## What you have now

`acme/app` has a root Policy and a Nested Policy in `src/billing/`. The payments team writes the Rules for `src/billing/` in its own file. Its Rule copies the Local `clean_review` of the root Policy, so the `open-ship/code_review` override is in one place. The migrations Rule of the root Policy counts in every folder, so a migration in `src/billing/` waits on a member of each team.

## Next

- [Locals and use](../approvals/nested-policies.md#locals-and-use): the parts of a Rule that a Local can hold, and the limits of `use`.
- [Nested Policies](../approvals/nested-policies.md#nested-policies): `nested` at the top of a Policy, and the mode of each Policy. It also tells how Open Ship checks the Nested Policies below a changed Policy.
- [Turn on Approvals in a Repo](../approvals.md#turn-on-approvals-in-a-repo): each People list entry, such as `org/team` and `pr/opened_by`.
- The [tutorials](../tutorials.md) list each tutorial.
