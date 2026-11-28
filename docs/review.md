# Turn on Review in a Repo

An Instance starts Runs only on the Repos that `repos` in the Instance config lists. An entry `acme/*` connects every Repo of the `acme` organization where the GitHub App is installed, also Repos made later. Each connected Repo also needs a Repo config: the file `.open-ship/config.yml` on the base branch of its pull requests. A Repo without this file gets no automatic Runs, so it is safe to connect a Repo before you write the file. Start from `repo-config.example.yml`.

## Default Repo config

To give Repos with no Repo config file automatic Runs, set `repo_defaults` in the Instance config. It has the same keys as `.open-ship/config.yml`:

```yaml
repos:
  - acme/*
repo_defaults:
  review:
    trigger: once
```

A Repo that has its own `.open-ship/config.yml` follows only that file: the file replaces the Default Repo config completely, and Open Ship merges no keys. So a maintainer sees the whole Repo config of a Repo in one place. Without `repo_defaults`, a Repo with no file gets no automatic Runs. `serve` and `check-config` check `repo_defaults` with the rules of a Repo config file, and refuse an Instance config with an invalid one.

`review.trigger` sets when a Review starts:

- `once`: when a pull request opens, reopens or is marked ready for review.
- `every-push`: as `once`, and also on each push.
- `manual`: only on a Command.

Automatic Reviews skip draft pull requests and pull requests from forks. Open Ship posts one tip comment that says why. Set `tips: off` in the Instance config to stop tip comments. A push that does not change the diff (an empty commit or a clean rebase) reuses the earlier Review, but only when no Important thread of an Open Ship Review was resolved after that Review completed. When a person resolved such a thread, a new Review starts, so the resolved thread is checked again. The Check of a reused Review has the title "Same diff as <sha>: earlier Review reused". When the reused Review has open Important Findings, the title is "Same diff as <sha>: earlier Review reused, Important Findings still open".

A later automatic Review covers only the change since the last Review. The last Review is the newest Review of the pull request that ran its Lenses. When its head commit is an ancestor of the new head commit, the Lenses get the diff between the two commits as the change to review, and the whole pull request diff only as context. Open Ship drops each Nit and Pre-existing Candidate finding outside the lines of that change, so a push does not get old Nits again. It keeps each Important Candidate finding on any line, as a full Review does. The follow-ups of the open threads of earlier Findings work on the whole pull request, as before. The review summary and the Check details name the two commits. The Severity line of the Check counts the open Findings of the pull request from this Review and from earlier ones, so `open-ship/code_review` still sees an open Important Finding that the later Review did not report again. These cases give a full Review of the whole pull request:

- `@open-ship review` and the re-run button on the Review Check.
- A Review level that is not the level of the last Review.
- A force push or a rebase: the head commit of the last Review is not an ancestor of the new head commit, or GitHub no longer has it.
- A merge commit in the commits since the last Review, such as a merge of the base branch: the change since the last Review then holds code of the base branch. A range of more than 1,000 commits also gives a full Review, because Open Ship cannot read each commit of it.
- A pull request with no earlier Review that ran its Lenses.

People with write access can comment these Commands on a pull request, also in a Repo without a Repo config:

- `@open-ship review` (or `review once`): start one Review of the head commit. While a Review of that commit runs, a second request starts nothing.
- `@open-ship review always`: start a Review now and on each push.
- `@open-ship review stop` (or `off`, `pause`): end the Reviews on each push.
- The re-run button on the "Open Ship Review" Check: start a new Review of that head commit, as `@open-ship review` does. The same rules apply: you need write access, a Review of that commit must not run already, and you are the Payer. The new Review completes the same Check. A Check of an older commit starts nothing.
- "Re-run all checks" on the page of an Open Ship Check: each Open Ship Check of that commit works as its own re-run button, with the same rules. The Review Check starts a Review, and the Approvals Check works as `@open-ship approvals rerun`. A commit that is no longer the head commit, or a closed pull request, starts nothing.

Open Ship puts a reaction on each Command comment from a person with write access, so you know that it read the comment. This applies to the Review, Approvals and Steward Commands:

- Eyes: Open Ship took the Command.
- Confused: Open Ship refused the Command. The Agent is off, the Steward is off in the Repo, a Finding ID is not known, or the Command does nothing, such as `@open-ship review now`, a Command on a closed pull request, or `@open-ship stop` with no Steward session. Look for the reply that says why, when there is one.

A comment from a person without write access gets no reaction. The GitHub App needs no new permission for reactions. When GitHub refuses a reaction, Open Ship writes a log line and does the Command as usual.

The Review Check has the title "Review queued" when the Review starts, and "Review in progress" when the first Lens starts. When the Review ends, the title gives the result.

Open Ship reads the Repo config from the base branch, so a pull request cannot change how it is itself reviewed. When a pull request changes `.open-ship/config.yml`, Open Ship posts a comment that lists each error in the new file. When GitHub errors stop this check, after the same retries as a Review, the comment says "Repo config check did not finish: <error>". A push checks the file again.

When GitHub answers with a server error (5xx), a rate limit (429) or a network error, Open Ship runs that step of the Review again, up to three times in all. When the step still fails, or GitHub refuses the call, the Review Check ends neutral with the title "Review did not finish: <error>". Comment `@open-ship review` to start the Review again.

## Review instructions

A Review follows `REVIEW.md` and the agent instruction files `AGENTS.md` and `CLAUDE.md`. Open Ship reads them from the base branch, at the root and in each parent folder of a changed file. A file in a folder applies to the files in that folder and below it. Write in them what the Review must check, what it must skip, and how to rate Severity. A pull request that changes one of these files does not change its own Review.

Open Ship leaves out the instruction files in a folder with one of these names, and in each folder below it: `test`, `tests`, `__tests__`, `testdata`, `fixtures`, `__fixtures__`, `golden`, `corpus`, `snapshots`, `__snapshots__`, `example`, `examples`, `sample`, `samples`, `demo`, `demos`, `generated`, `vendor`, `third_party`, `third-party`, `thirdparty`, `node_modules`, `bower_components`, `external`, `extern`, `deps`, `godeps`, `pods`, `carthage`, `site-packages`, `contrib`. A name matches the whole folder name at any depth, in any case: `Tests/` is left out, and `integration-tests/` is not. Test, example, generated and third-party code thus cannot change the Review. The root files and the files that the root `REVIEW.md` includes are never left out.

Open Ship reads at most 20,000 characters from one file and 60,000 characters from all files together, from the root down. It also reads only the 30 folders nearest the root. When a limit cuts text, the review summary and the Check details say which file was cut.

To keep the instructions in several files, write a line that holds only `@<path>` in the root `REVIEW.md`, for example `@docs/review/security.md`. Open Ship then reads the file at that path from the Repo root. It reads the file from the base branch too, so a pull request cannot change an included file for its own Review. The rules for includes are:

- The root `REVIEW.md` includes at most 8 files. An `@` line in another `REVIEW.md` or in an included file is plain text.
- Included files count toward the limits of 20,000 characters for one file and 60,000 characters for all files. Open Ship reads an included file whole or not at all.
- Open Ship leaves out a file that is missing on the base branch, a file past a limit, and each `@` line after the eighth. The Check details name each file that it left out.
- Included files are not protected files. Approvals treats a change to one like a change to any other file.

## Earlier Findings

Each Finding shows an ID after its Severity, such as `f-1a2b3c4d`. The ID comes from a hash of the Review Run and the Finding, so it does not change when the Instance restarts. A Finding that a later Review still finds keeps the ID of its open thread. The Approvals Command `@open-ship approvals resolve <id>` names Findings by these IDs (see [Finding resolution](approvals/conditions.md#finding-resolution)).

Each Review follows up the open threads of the Findings that earlier Reviews posted. When a push fixed a Finding, the Review resolves its thread. When the problem is still there, the thread stays open and the Review does not post the Finding again. Reply in the thread to explain why a Finding is wrong: the next Review reads the reply, and when the reply holds, it does not report the Finding again. The thread stays open, but later Reviews do not read it again until it gets a new reply.
