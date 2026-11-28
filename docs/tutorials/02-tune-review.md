# 02: A Review tuned for your team

This tutorial continues on the Instance and the Repo `acme/app` of tutorial 01. There, the Default Repo config of the template gave `acme/app` one Review when a pull request opens. Here, you give `acme/app` its own Repo config and a `REVIEW.md`. They set when a Review starts, how deep it goes and what it checks. Then you start Reviews with the Review Commands and the re-run button. Last, you reply to a wrong Finding, so that the next Review does not report it again.

## Before you start

- The Instance of [tutorial 01](01-first-review.md), with the GitHub App installed on `acme/app`.
- Write access to `acme/app`. Open Ship takes a Command only from a person with write access.
- Spend for about eight Reviews. On the Instance of tutorial 01, the Instance Credential pays for each Review (see [Credentials and Spend](../credentials.md)). [Personal sign-ins](../credentials/personal-sign-ins.md) tells who the Payer of each Run is.

## Steps

1. On a new branch of `acme/app`, add the Repo config `.open-ship/config.yml`:

   ```yaml
   # .open-ship/config.yml
   version: 1
   review:
     trigger: once
     level: standard
   ```

   `review.trigger: once` starts one Review when a pull request opens, reopens or is marked ready for review. [Turn on Review in a Repo](../review.md) gives the other triggers. `review.level` sets the Review level: `quick`, `standard` or `deep`. A deeper level uses more Lenses and costs more. [`open-ship.example.yml`](../../open-ship.example.yml) tells what each level does.

   This file replaces the Default Repo config of tutorial 01 completely, so it must hold each setting that `acme/app` needs. [`repo-config.example.yml`](../../repo-config.example.yml) shows each key.

   Push the branch, and open a pull request.

   **Done when:** the `Open Ship Review` Check of the pull request shows a result, and the pull request has no comment that starts with `` **Open Ship**: `.open-ship/config.yml` in this pull request has ``. When it has such a comment, fix each error that the comment lists, and push. The comment then says `` **Open Ship**: `.open-ship/config.yml` in this pull request is valid (at <sha>). ``

2. On the same branch, add `REVIEW.md` at the root of the Repo. Write in it what the Review must check, what it must skip, and how to rate Severity:

   ```markdown
   # Review rules

   - Rate a missing test for a changed behavior as Important.
   - Report each API route that does not check the session of the user.
   - Do not report style. The linter checks it.
   ```

   Open Ship reads the Repo config and `REVIEW.md` from the base branch of a pull request, so a pull request cannot change its own Review. Merge the pull request.

   **Done when:** the default branch of `acme/app` has `.open-ship/config.yml` and `REVIEW.md`.

3. Push a new branch with a code change, and open a pull request that is not a draft. Change a behavior and add no test, so that the rule of `REVIEW.md` applies.

   **Done when:** the pull request has the `Open Ship Review` Check, with the title `Review queued`. Its details start with `Open Ship queued a Review of this commit at the Standard Review level.` When the Review ends, the title gives the result, such as `1 finding: 1 Important`.

4. Push one more commit to the pull request. With `trigger: once`, a push starts no Review. Comment `@open-ship review` on the pull request.

   **Done when:** the comment has the 👀 (eyes) reaction, and the new head commit has the `Open Ship Review` Check with the title `Review queued`. A 😕 (confused) reaction means that Open Ship refused the Command: look for the reply that says why.

5. Push one more commit, and comment `@open-ship review always`. A Review of the head commit starts now, and each later push starts one more. Then push one more commit.

   **Done when:** the comment has the 👀 (eyes) reaction, and each of the two new head commits has the `Open Ship Review` Check. The details of the Check of the last commit say `This Review covered only the change from <sha> to <sha>, the commits since the last Review.`

6. Open the **Checks** tab of the pull request, and select the `Open Ship Review` Check of the head commit. Select the re-run button that GitHub shows for the Check. The re-run button works as `@open-ship review`: you are the Payer, and it starts a Review of the whole pull request. A Check of an older commit starts nothing.

   **Done when:** the same Check goes back to the title `Review queued`, and then gives the result.

7. Comment `@open-ship review stop`, and push one more commit. Wait two minutes, then comment `@open-ship review`.

   **Done when:** the `@open-ship review stop` comment has the 👀 (eyes) reaction. The new head commit gets the `Open Ship Review` Check only after your `@open-ship review` comment, with the title `Review queued`.

8. Find a Finding that is wrong in one of the Reviews. A Finding is a review comment on its line, such as `` 🔴 **Important** `f-1a2b3c4d` ``. Reply in its thread, and tell why the Finding is wrong. For example: `The caller checks the session on line 12, so this route does not need to check it.` Then comment `@open-ship review`. The next Review reads the reply.

   **Done when:** the Check of the new Review does not list the `path:line` of that Finding, and the count in its title does not include it. The thread stays open. When the Review still lists the Finding, the reply did not hold. Give more detail in a new reply, and comment `@open-ship review` again.

## What you have now

`acme/app` has its own Repo config and a `REVIEW.md` on its default branch. Each pull request gets one Review at the Standard Review level when it opens, and the Review follows the rules of `REVIEW.md`. You can start one more Review with `@open-ship review` or the re-run button, start a Review on each push with `@open-ship review always`, and stop them with `@open-ship review stop`. A reply in a Finding thread keeps a wrong Finding out of the next Reviews.

## Next

- [Turn on Review in a Repo](../review.md): the triggers, each Review Command, the reactions, and when a Review covers the whole pull request.
- [Review instructions](../review.md#review-instructions): `AGENTS.md` and `CLAUDE.md`, instruction files in folders, `@<path>` lines that include more files, and the limits.
- [Rules of this repository](../review/rules.md): the `REVIEW.md` rules that Open Ship uses on itself.
- [Earlier Findings](../review.md#earlier-findings): Finding IDs, and how a Review follows up the threads of earlier Findings.
- [Credentials and Spend](../credentials.md): who pays for a Review, and the Spend limits of a Repo.
- [03: A Steward push that fixes a failing check](03-steward.md): the next tutorial.
