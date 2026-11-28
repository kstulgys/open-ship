# 04: Auto-approve docs changes and gate code changes

This tutorial writes a Policy for `acme/app`. Open Ship approves a pull request that changes only docs. A pull request that changes code waits on one person who did not write it. Open Ship approves it only when its Review left no Important Finding open. You start the Policy in Observe mode, so that you see each result before the Check can block a merge. Then you move it to Enforce mode, and make GitHub require the Approvals Check.

## Before you start

- The Instance and the GitHub App from [tutorial 01](01-first-review.md). Each new pull request in `acme/app` gets a Review.
- A second person with write access to `acme/app`. That person fills the Seat on a pull request that you wrote.
- Admin access to `acme/app`, for the branch protection settings in step 6.

This tutorial takes the docs of `acme/app` to be in `docs/`, its code to be in `src/`, and its default branch to be `main`. Change the paths and the branch name to match your Repo.

## Steps

1. Push a branch that adds the Policy, and open a pull request:

   ```yaml
   # .open-ship/approvals.yml
   version: 1
   mode: observe
   rules:
     - purpose: Docs changes are routine
       paths: ["docs/**"]
       verdict:
         open_ship: approves
     - purpose: Code needs one person who did not write it, and Open Ship approves only after a clean Review
       paths: ["src/**"]
       verdict:
         open_ship: comments
         seats:
           - count: 1
             from: [humans, "!pr/authors"]
       override:
         - if: "open-ship/code_review = pass"
           verdict: { open_ship: approves }
   ```

   `mode: observe` makes the Check end neutral, and Open Ship never approves. `paths` gives the files of each Rule. `verdict.open_ship` says what Open Ship may do: `approves` lets it approve, and `comments` does not. The code Rule has one Seat, which any person with write access can fill, except a pull request author (`!pr/authors`). Its override reads the built-in Classifier `open-ship/code_review`: it is `pass` when the Review of the head commit left no Important Finding open. Only then does the override let Open Ship approve. A file that no Rule covers, such as `package.json`, asks nobody, and Open Ship does not approve a pull request that changes it.

   Merge the pull request. Open Ship reads the Policy only from the default branch, so the Policy applies from the merge on.

   **Done when:** `.open-ship/approvals.yml` is on `main`. The `Open Ship Review` Check of the pull request shows a result, and the pull request has no comment that starts with `` **Open Ship**: `.open-ship/approvals.yml` in this pull request has ``. When it has such a comment, fix each error that the comment lists, and push. The comment then says `` **Open Ship**: `.open-ship/approvals.yml` in this pull request is valid (at <sha>). ``

2. Push a branch that changes only a file in `docs/`, and open a pull request that is not a draft.

   **Done when:** the pull request has the `Open Ship Approvals` Check with the title `(observe mode) Passed and approved by Open Ship`. Its summary starts with `Observe mode: this Check never blocks and Open Ship never approves.` The pull request has no approving review from Open Ship.

3. Push a branch that changes a file in `src/`, and open a pull request that is not a draft. The Repo config starts a Review, as in tutorial 01. When your Repo config has `review.trigger: manual`, comment `@open-ship review` to start it.

   **Done when:** while the Review runs, the title of the `Open Ship Approvals` Check is `(observe mode) Waiting on open-ship/code_review`. When the Review ends, the title is `(observe mode) Waiting on human review from any person who is not an author (0/1)`. Open Ship also posts a comment that starts with `**Open Ship Approvals** for <sha>:`. Its line `` - `open-ship/code_review`: pass `` or `` - `open-ship/code_review`: fail `` gives the result of the Review.

4. Ask the second person to comment `@open-ship approve` on the code pull request. The Command fills a Seat for that person on the head commit, as an approving review does.

   **Done when:** the comment gets the eyes reaction. The title of the `Open Ship Approvals` Check is `(observe mode) Passed and approved by Open Ship` when `open-ship/code_review` is `pass`, or `(observe mode) Passed with no approval from Open Ship` when it is `fail`. The line of the code Rule in the Check summary shows `Seats 1/1 (filled by @<login>)`.

5. Push a branch that changes `mode: observe` to `mode: enforce` in `.open-ship/approvals.yml`, and open a pull request. The Policy is a protected file. The pull request waits on one person who is not an author, and Open Ship never approves it (see [Protected files](../approvals.md#protected-files)). Ask the second person to comment `@open-ship approve` on it, and merge it. The merge starts a [Policy change](../approvals/policy-changes.md) Run: Open Ship evaluates each open pull request again with the new Policy.

   **Done when:** the docs pull request from step 2 first has the Check title `Policy changed: not evaluated yet`. Then its title is `Passed and approved by Open Ship`, with no `(observe mode)` at the start. The pull request has an approving review from Open Ship that starts with `Open Ship approves <sha>: every Rule of the Policy that applies lets Open Ship approve, and every Seat is filled.`

6. In the settings of `acme/app` on GitHub, add a branch protection rule for `main`. Turn on **Require a pull request before merging**, and set **Require approvals** to 1. Turn on **Dismiss stale pull request approvals when new commits are pushed**. Turn on **Require status checks to pass before merging**, and add the check `Open Ship Approvals`. Save the rule. GitHub counts Open Ship's approving review as the one approval. When Open Ship does not approve a code pull request, the second person approves it on GitHub. That review fills the Seat and is the one approval. Then open a new pull request that changes a file in `src/`.

   **Done when:** the checks list of the new pull request shows `Open Ship Approvals` as **Required**. GitHub does not let you merge it while the Check title is `Waiting on open-ship/code_review` or `Waiting on human review from any person who is not an author (0/1)`.

## What you have now

`acme/app` has a Policy in Enforce mode. Open Ship approves each pull request that changes only docs. A code pull request waits on one person who did not write it. Open Ship approves it only after a Review with no open Important Finding. GitHub merges no pull request into `main` until the `Open Ship Approvals` Check passes.

## Next

- [Turn on Approvals in a Repo](../approvals.md#turn-on-approvals-in-a-repo): the other `paths` patterns, `verdict.open_ship: blocks`, and each People list entry.
- [Approvals Commands](../approvals.md#approvals-commands): `approvals rerun`, `approvals resolve` and the re-run button.
- [Conditions and overrides](../approvals/conditions.md): the other facts that a condition reads, `open-ship/code_review.severity`, and [Finding resolution](../approvals/conditions.md#finding-resolution).
- [Reuse after a push](../approvals/reuse.md): keep approvals after a small push.
- [05: Gate risky changes with a custom Classifier](05-custom-classifier.md): the next tutorial, a custom Classifier that rates how risky each pull request is.
