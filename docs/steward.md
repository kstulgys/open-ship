# Steward

## Turn on the Steward in a Repo

The Steward keeps a pull request green and mergeable. It fixes failing checks, resolves merge conflicts, fixes Important Findings and answers review comments in a Sandbox, and pushes new commits to the head branch. One Steward session runs for each pull request. Between events it sleeps and makes no model calls.

`steward.mode` in the Repo config sets when a session starts:

- `off` (default): never. A person who asks gets one comment that says the Steward is off.
- `manual`: when a person with write access adds the `open-ship-steward` label or comments `@open-ship steward` (or its alias `@open-ship watch`).
- `on`: as `manual`, and also when a pull request opens, reopens or is marked ready for review. A push to an open pull request with no session also starts one, so pull requests that were open before you set the mode get a session at their next push. A push starts a session at most once on each pull request, and never on a pull request where a person stopped a session with `@open-ship stop` or by removing the label.
- `on-drafts`: as `on`, and also on draft pull requests.

`steward.authors.include` and `steward.authors.exclude` limit the sessions that `on` and `on-drafts` start by themselves. An author can opt one pull request out: with `<!-- open-ship-steward-disable -->` in the pull request description, `on` and `on-drafts` start no session on it. The label and the Command still start one. In a Repo with no Repo config file and no Default Repo config, the label and the Command still start a session. With `agents.steward: off` in the Instance config, no session starts in any Repo (see [Turn an Agent off](configure.md#turn-an-agent-off)).

A session wakes on a failing check, a push, a Command, a push to the base branch, a review comment, a Review with an Important Finding, and an Approvals Check that a custom Classifier holds. It works on each item once:

- A failing check of the head commit: it fixes the cause when it is in code that the pull request touches.
- A merge conflict with the base branch: it merges the base branch into the head branch, resolves the conflicts and pushes the merge commit. It refuses to push a file that still has a conflict marker.
- An open Important Finding of Open Ship's Review: it pushes a fix, and the next Review resolves the thread. An Important Finding that is only in the Review body ("Findings outside the diff") counts too. Nit and Pre-existing Findings do not wake it.
- A custom Classifier whose answer holds the Approvals Check in enforce mode (see [Custom Classifiers](approvals/classifiers.md)): it pushes a change when a commit can change the answer, for example a missing test. An answer holds the Check when another answer would bring the Check nearer to a pass: with that answer, the Check passes where it now does not pass, the Check does not fail where it now fails, or the Check waits on fewer Seats. When the answer `low` asks for one Seat and the answer `high` asks for two, the answer `high` wakes the session and the answer `low` does not (see [Conditions and overrides](approvals/conditions.md)).
- A review comment from a person with write access: for a small, specific change, it pushes the change and replies in the thread. For a large or design change, it replies and pushes nothing. Review comments from users without write access do not wake it.
- A review comment or the text of a review from a bot that `steward.bots` lists: it pushes a fix when one fits, and it never replies in the bot's thread. Comments from other bots do not wake it. A person's reply in a thread that such a bot started reaches the session as an instruction, so the Steward does not reply in that thread either.

`steward.bots` lists bot logins without the `[bot]` suffix, for example for a lint bot and a security bot:

```yaml
steward:
  mode: manual
  bots: [lintbot, securitybot]
```

A listed bot can steer what the session pushes, so list only bots that you trust.

`steward.update_branch` in the Repo config sets when the Steward merges the base branch into the head branch:

- `conflict` (default): only to resolve a merge conflict, as above.
- `behind`: also when the head branch is behind the base branch with no conflict. The Steward merges the base branch in and pushes the merge commit with a push comment. This needs no model call. It merges each base branch commit in at most once, so it pushes at most one merge for each push to the base branch. When git finds a conflict in the merge, a round resolves it as above.
- `never`: the Steward never merges the base branch in. For a merge conflict, it posts one comment that asks for the branch to be updated, and pushes nothing. It posts again only when a new head commit also conflicts.

`steward.sandbox_size` in the Repo config asks for a Sandbox size: `standard` or `large`. For example, a large monorepo can ask for `large`. Without the key, the Instance sends no size, and the Sandbox service uses its default size. Only the `remote` backend reads the key. It sends the size to the Sandbox service, and the service sets the CPU, memory and disk of each size (see [Remote Sandbox service](steward/remote-sandboxes.md#remote-sandbox-service)). On the other backends the key has no effect, and `check-config` says so. The merge of `update_branch: behind` runs only git, so it asks for the `small` size whatever the Repo config says. A Repo config cannot select `small`.

```yaml
steward:
  mode: manual
  sandbox_size: large
```

A GitHub App made before the Steward handled merge conflicts must also subscribe to the `push` event (app settings, Permissions & events), so that a push to a base branch reaches the session.

The Steward can run a failed GitHub Actions job again when the log shows a flaky failure, such as a timeout or a network error. It calls the Instance tool `rerun_failed_job` with the check name, and the Instance runs the failed job again with the app token. The Sandbox gets no token. The Instance runs each job again at most once for each head commit, and refuses a check that GitHub Actions did not run. When the job fails again, the next round looks at the failure, and it cannot run the job again. A GitHub App made before this feature must also get the `actions` write permission (app settings, Permissions & events, Repository permissions, Actions: Read and write). After you save the change, accept the new permission on each installation. Without it, GitHub refuses the re-run and the round reads the error.

People with write access can steer it:

- `@open-ship <instruction>`: the next round does what the comment asks, for example `@open-ship rename the helper to parseConfig`. On a pull request with no running session, Open Ship replies that no session took the instruction and says how to start one.
- `@open-ship stop`, or removing the `open-ship-steward` label: the session ends at once. A push that the session tries after this is refused. `@open-ship steward stop`, `@open-ship unwatch` and `@open-ship watch stop` are aliases of `@open-ship stop`.

`@open-ship steward` gets the eyes reaction when Open Ship starts the session or the session runs already. An instruction and `@open-ship stop` get the eyes reaction when a running session takes them. Each gets the confused reaction when the Steward is off, except a `stop` that ends a running session, and an instruction or `stop` also gets it when no session runs. `@open-ship steward` also gets it when a Spend limit stops the start, and when the Steward refuses the pull request. The Steward refuses a closed pull request and a fork. It also refuses a pull request that a bot opened, or whose author has no write access.

Two labels show the session on the pull request:

- `open-ship-steward`: Open Ship adds it when a session starts, by the Repo config, the label or a Command, and removes it when the session ends.
- `open-ship-steward-working`: Open Ship adds it when a round starts and removes it when the round ends, also after an error. Do not push to the head branch while it is on.

GitHub makes each label in the Repo the first time Open Ship adds it. Open Ship's own label changes do not start or end a session. When GitHub refuses a label change, Open Ship writes a log line and the session goes on.

When the Instance Spend limit or the Repo `spend_limits.steward` limit for the month stops a round, or stops a round before it starts, the session is Paused. A model call that the model provider refuses with HTTP 402 (the model payment limit) also pauses the session. It does not end:

- It posts one comment that names the limit and says what wakes it, removes the `open-ship-steward-working` label and keeps the `open-ship-steward` label.
- A push, a comment, a Command or a failing check wakes it. When the limit allows Spend again, for example in the next month or after a person raises the limit, it works on the failing checks, conflicts, Findings, review comments and instructions that it holds. When the limit still holds, it sleeps again and posts no new comment.
- `@open-ship stop` and removing the label end a Paused session at once, and it ends after 7 days with no activity, as a session that waits.

A later pause, after a round ran, posts a new comment.

A session also ends when the pull request closes, after 7 days with no activity, at the Steward Spend limit of the pull request (`spend_limits.steward_per_pull_request`, see [Spend limits](credentials.md#spend-limits)), and when a round fails with an error. It posts a comment that says why, except on a closed pull request. After an error, the comment gives the error message, and the session removes its Sandbox. Comment `@open-ship steward` to start a new session.

A session can end while a round runs, for example when a person merges the pull request before the Steward pushes its fix. The push of that round is then refused, and its change is lost with the working folder. The "pushed no change" comment says why the session ended and that the change is on no branch. After a merge, it asks for the fix in a new pull request.

### Disk space of the Steward

The Steward keeps git data in the data folder (`data_dir`) of the node that runs the round. On an Instance stack, that folder is on the node, and a new node starts with an empty folder: its first round of a Repo fetches the mirror again. The folder holds:

- `forge-git/<owner>/<repo>.git`: one bare mirror for each Repo. Each round fetches the head branch of its pull request into the mirror, and pushes its commits from it. The mirror keeps its copy of the head branch while the session runs, so that the next fetch gets only the new commits. A round that merges the base branch also fetches the base branch. That copy stays, because the sessions of other pull requests use the same base branch.
- `steward/`: one bare repository for each round that runs. The round deletes it with its Sandbox when it ends.

When a session ends, for each of the reasons above, the Instance deletes the copy of the head branch from the mirror. After a session end, it also runs `git gc --prune=now` on the mirror, at most once a day, which deletes the commits that no copy of a branch holds. The gc starts when each fetch and push of the same Repo has finished, and a round that starts during the gc waits for it. The mirror thus holds the history of the base branches and of the head branches of running sessions, and an ended session frees its space at the next gc.

### Steward instructions

The Steward follows `.open-ship/steward.md`, `AGENTS.md` and `CLAUDE.md` from the base branch, in that order. Write in `.open-ship/steward.md` the rules that only the Steward needs, for example how to write commit messages or which tests to run before a push. The Review does not read this file. Open Ship reads these files only at the root of the Repo, and at most 20,000 characters from each file. A pull request that changes one of these files does not change how the Steward works on it. `.open-ship/steward.md` is a protected file (see [Protected files](approvals.md#protected-files)).

### The workspace of a round

When no setup script runs in the Sandbox of a round, the round prompt tells the model to prepare the workspace before it changes code:

- It finds the toolchain and the package manager from the lockfiles, manifests and version files of the Repo (such as `package-lock.json`, `pyproject.toml`, `go.mod` or `.nvmrc`), and from the CI workflow files (`.github/workflows/*.yml`), which name the install, build and test commands of the checks.
- It installs the dependencies with the project's own commands. When the Sandbox does not have the toolchain version that the project asks for, it installs that version (see [Tools in the Sandbox](steward/sandbox.md#tools-in-the-sandbox)).
- It runs the command of each failing check to reproduce the failure, and runs it again after the fix, before it pushes.
- When the install cannot work, for example because a private registry needs a token or the tests need a service, it says so in the push comment or in the "pushed no change" comment. It names what a setup script or a Sandbox secret would add.

When a setup script runs, the prompt says that the workspace is prepared, and still points to the CI workflow files for the commands of the checks. A setup script comes from a Sandbox environment of the Instance config (`steward.environment`) or, when the Instance config allows it, from `steward.sandbox` in the Repo config (see [Sandbox environment in the Repo config](steward/sandbox.md#sandbox-environment-in-the-repo-config)).

To see what a setup script did, open the Run page of the Steward session on the [dashboard](dashboard.md). The section "Setup scripts" has one item for each round with a setup script: the round number, the exit code, the duration and the last 4,000 characters of the output, folded under "End of the output". The output of a script that failed shows open. The value of each variable of the Sandbox environment shows as `***`, as in a comment. A script that passes makes no pull request comment, and the model does not get its output. A Run page with no setup script shows no "Setup scripts" section.

## Sandboxes

A Steward session runs model-written commands in a Sandbox.

- [Sandbox backend](steward/sandbox.md): the `docker`, `e2b`, `sprites`, `remote` and `local` backends, Sandbox environments, the Sandbox environment in the Repo config, the tools in each Sandbox and the Docker socket.
- [Sandboxes off the Instance host](steward/remote-sandboxes.md): a remote Docker host, E2B, Fly Sprites or a Sandbox service, for a platform with no Docker daemon.
- [Remote Sandbox protocol](steward/remote-sandbox-protocol.md): the HTTP protocol that a Sandbox service answers for the `remote` backend.