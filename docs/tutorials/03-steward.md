# 03: A Steward push that fixes a failing check

This tutorial continues on the Instance of tutorial 01. You turn on the Steward in `acme/app` for the sessions that a person starts. You write the Steward instructions for its commits in `.open-ship/steward.md`. Then you start a Steward session with the label, see the Steward fix a failing check and push, give it an instruction, and stop it. Then the Operator adds a Sandbox environment with a private npm token, so that the Steward can install private packages.

## Before you start

- The Instance and the GitHub App of [tutorial 01](01-first-review.md). The Instance runs on Railway, so its Sandbox backend is E2B.
- Write access to `acme/app`. The Steward works only on a pull request from a branch in `acme/app` that a person with write access opened.
- A workflow in `acme/app` that runs the tests on each pull request, such as a GitHub Actions workflow. Its check fails when a test fails.
- For steps 8 to 10: access to the service on Railway, and an npm token that can only read your private packages. In step 8, edit `OPEN_SHIP_CONFIG_YAML` in the **Variables** tab in block style, as in [Change the Instance config after deploy](../hosting/railway.md#change-the-instance-config-after-deploy).

## Steps

1. Turn on the Steward in `acme/app`. Add these lines to `.open-ship/config.yml`, open a pull request with the change, and merge it:

   ```yaml
   # .open-ship/config.yml (part): add the steward lines, keep the other lines
   steward:
     mode: manual
   ```

   With `manual`, a session starts only when a person asks for it. When `acme/app` has no `.open-ship/config.yml` yet, also add `review:` with `trigger: once`. A Repo config file replaces the Default Repo config completely, so without these lines the Repo gets no Review when a pull request opens. For the modes `on` and `on-drafts`, see [Turn on the Steward in a Repo](../steward.md#turn-on-the-steward-in-a-repo).

   **Done when:** the `Open Ship Review` Check of the pull request shows a result, and the pull request has no comment that starts with `` **Open Ship**: `.open-ship/config.yml` in this pull request has ``. When it has such a comment, fix each error that the comment lists, and push. The comment then says `` **Open Ship**: `.open-ship/config.yml` in this pull request is valid (at <sha>). `` The default branch of `acme/app` has the `steward` lines.

2. Write the Steward instructions. Add the file `.open-ship/steward.md` with the rules that only the Steward needs, open a pull request, and merge it. For example:

   ```markdown
   # Steward instructions

   - Start each commit subject with `fix:`, and keep it under 72 characters.
   - Run `npm test` before each push. Push only when all tests pass.
   ```

   The Steward reads this file from the default branch, before `AGENTS.md` and `CLAUDE.md`. The Review does not read it (see [Steward instructions](../steward.md#steward-instructions)).

   **Done when:** the default branch of `acme/app` has `.open-ship/steward.md`.

3. Open a pull request that breaks a test. For example, change the return value of a function that a test checks. Push a branch, and open a pull request that is not a draft. When the test check fails, add the `open-ship-steward` label to the pull request.

   **Done when:** the test check of the head commit failed, and the pull request has the `open-ship-steward` label. While the Steward works, the pull request also has the `open-ship-steward-working` label. Do not push to the branch while this label is on.

4. Wait for the Steward push. The Steward works in an E2B Sandbox. It fixes the cause of the failing check when the cause is in code that the pull request changes. Then it pushes a commit to the head branch and comments.

   **Done when:** the pull request has a comment that starts with `` **Open Ship Steward** pushed 1 commit to `<branch>`: `` (or `2 commits` and so on). The comment lists the commit, the files that changed, and a `git revert` command under `To undo this push, run:`. The commit subject starts with `fix:`, as `.open-ship/steward.md` asks. The test check passes on the new head commit, and the `open-ship-steward-working` label is gone.

5. Give the Steward an instruction. Comment on the pull request with the trigger phrase and the instruction, for example `@open-ship add a test for an empty list`.

   **Done when:** the comment gets the eyes reaction. When the round ends, the pull request has a new comment that starts with `**Open Ship Steward** pushed`. When the Steward made no change, the comment is `**Open Ship Steward** pushed no change.` with the reason.

6. Stop the session. Comment `@open-ship stop`.

   **Done when:** the comment gets the eyes reaction, the `open-ship-steward` label is gone, and the pull request has the comment `` **Open Ship Steward** stopped: `@open-ship stop` ended the session. It pushes nothing more. Comment `@open-ship steward` to start a new session. ``

7. Comment `@open-ship steward` to start a new session. You are the [Payer](../credentials/personal-sign-ins.md) of the session.

   **Done when:** the comment gets the eyes reaction, and the `open-ship-steward` label is on the pull request again. The pull request has a comment that starts with `**Open Ship Steward** is on this pull request. No check failed on`. When a check failed or the Review left an Important Finding open, the session starts a round for it at once. Then the pull request gets no such comment, and the round ends with a comment that starts with `**Open Ship Steward** pushed`.

8. Add a Sandbox environment with the private npm token. This step is for the Operator. On Railway, add the variable `NPM_TOKEN` to the service, with the npm token as its value. Then add the `environments` lines under `sandbox` in `OPEN_SHIP_CONFIG_YAML`, and deploy:

   ```yaml
   # OPEN_SHIP_CONFIG_YAML (part): add the environments lines, keep the other lines
   sandbox:
     backend: e2b
     environments:
       node-private:
         template: base
         setup: |
           npm config set //registry.npmjs.org/:_authToken "$NPM_TOKEN"
           npm ci
         env: [NPM_TOKEN]
   ```

   The setup script runs at the start of each round, before the model's first command. Each command in the Sandbox gets `NPM_TOKEN`. Model-written code can read the token and send it out. Give the Sandbox only a token that can read packages (see the warning in [Sandbox environments](../steward/sandbox.md#sandbox-environments)). `template` names the E2B template of the Sandbox. The setup script needs npm in it. When your Repo needs other tools, make an E2B template with them and name it here (see [E2B](../steward/remote-sandboxes.md#e2b)). On an Instance with the `docker` backend, a Sandbox environment names an `image` in place of a `template` (see [Sandbox environments](../steward/sandbox.md#sandbox-environments)).

   **Done when:** the deploy log shows `Open Ship listening on`, and `curl https://<service>.up.railway.app/healthz` answers `{"status":"ok"}`. When `NPM_TOKEN` is not set, the deploy log shows `the environment variable NPM_TOKEN is not set`, and the Instance does not start.

9. Select the Sandbox environment in `acme/app`. Add this line to `.open-ship/config.yml`, open a pull request with the change, and merge it:

   ```yaml
   # .open-ship/config.yml (part): add the environment line under steward, keep the other lines
   steward:
     environment: node-private
   ```

   **Done when:** the `Open Ship Review` Check of the pull request shows a result, and the pull request has no comment that starts with `` **Open Ship**: `.open-ship/config.yml` in this pull request has ``. When it has such a comment, fix each error that the comment lists, and push. The comment then says `` **Open Ship**: `.open-ship/config.yml` in this pull request is valid (at <sha>). `` The default branch of `acme/app` has the `environment` line.

10. Run a command in the Sandbox environment. On the pull request of step 7, comment `@open-ship run npm test and report the result`.

    **Done when:** the round ends with a comment that starts with `**Open Ship Steward** pushed`. No comment starts with `**Open Ship Steward** stopped round`: that comment shows the end of the output of a setup script that failed.

11. End the session. Remove the `open-ship-steward` label from the pull request.

    **Done when:** the pull request has the comment `` **Open Ship Steward** stopped: the `open-ship-steward` label was removed. It pushes nothing more. ``

## What you have now

The Steward runs in `acme/app` when a person adds the `open-ship-steward` label or comments `@open-ship steward`. It fixes failing checks, does what an instruction asks, and stops at `@open-ship stop` or when a person removes the label. Its commits follow the Steward instructions in `.open-ship/steward.md`. Its rounds run in the Sandbox environment `node-private` on E2B, which installs your private npm packages.

## Next

- [Turn on the Steward in a Repo](../steward.md#turn-on-the-steward-in-a-repo): the other modes, the bots that the Steward listens to, and when a session pauses or ends. It also tells how the Steward updates the head branch, and how it works on merge conflicts and Findings.
- [Sandbox backend](../steward/sandbox.md): the `docker` form of a Sandbox environment, and its `network` setting.
- [E2B](../steward/remote-sandboxes.md#e2b): E2B templates and the E2B settings of the Instance config.
- [Spend limits](../credentials.md#spend-limits): the Steward Spend limit for a Repo and for one pull request.
- [04: Auto-approve docs changes and gate code changes](04-approve-docs-gate-code.md): the next tutorial.
