# 03: A Steward push that fixes a failing check

This tutorial continues on the Instance of tutorial 01, on Fly. The Operator turns on the `sprites` Sandbox backend, so that the Steward runs each round in a Fly Sprite. You turn on the Steward in `acme/app` for the sessions that a person starts, and write the Steward instructions for its commits in `.open-ship/steward.md`. Then you start a Steward session with the label, see the Steward fix a failing check and push, give it an instruction, and stop it. Then the Operator adds a Sandbox environment with a private npm token, so that the Steward can install private packages.

## Before you start

- The Instance and the GitHub App of [tutorial 01](01-first-review.md), and the folder of the Instance with `open-ship.yml` and `fly.toml`. Change the Instance config as in [Change the Instance config](../hosting/fly.md#change-the-instance-config): edit `open-ship.yml`, then send it to Fly with `fly secrets set`.
- A Sprites token from the Fly account of the Instance. Make it at [sprites.dev/account](https://sprites.dev/account). A Fly Machine has no Docker daemon, so the Steward runs its Sandboxes in Fly Sprites. The token comes from the same Fly account, so you need no account with another Sandbox service. The Free plan of Fly allows up to 3 Sprites, and each Steward round uses one (see [Sprites](../steward/remote-sandboxes.md#sprites) for the limits and prices). On a home server of [tutorial 08](08-home-server.md), you need no Sprites token: do [The Steward on a home server](../hosting/home-server.md#the-steward-on-a-home-server) in place of step 1.
- Write access to `acme/app`. The Steward works only on a pull request from a branch in `acme/app` that a person with write access opened.
- A workflow in `acme/app` that runs the tests on each pull request, such as a GitHub Actions workflow. Its check fails when a test fails. The Steward reads check runs, such as the checks of GitHub Actions. It does not read commit statuses, so a CI that reports only a commit status starts no round.
- For steps 8 to 10: an npm token that can only read your private packages.

## Steps

1. Turn on the `sprites` Sandbox backend. This step is for the Operator. Set the Sprites token as a Fly secret. `--stage` stores the secret and starts no restart. The next `fly secrets set` gives it to the Machine:

   ```sh
   fly secrets set SPRITES_TOKEN=<token> --stage
   ```

   Add the `sandbox` lines to `open-ship.yml`:

   ```yaml
   # open-ship.yml (part): add the sandbox lines, keep the other lines
   sandbox:
     backend: sprites
   ```

   Send the Instance config to Fly. Fly then restarts the Machine with the new Instance config and the Sprites token:

   ```sh
   fly secrets set OPEN_SHIP_CONFIG_YAML=- < open-ship.yml
   ```

   `sandbox.sprites.token_env` names the variable of the token, and its default is `SPRITES_TOKEN`. Only the Instance's own Sprites calls use the token, and it never enters a Sandbox. Each Steward round runs in its own Sprite, and the Instance removes the Sprite when the round ends.

   **Done when:** `fly logs --no-tail` shows `Open Ship listening on`, and `curl https://<app>.fly.dev/healthz` answers `{"status":"ok"}`. To check that the Sprites token works, run `check-config` on the Machine. It reads the Fly secrets, and it makes a call in a Sprite:

   ```sh
   fly ssh console -C "node /app/src/cli.ts check-config"
   ```

   The last line is `Sandbox backend sprites, environment default: working`, with the git version of the Sprite. When `SPRITES_TOKEN` is not set, the Instance does not start, and `fly logs --no-tail` shows `sandbox.sprites.token_env: the environment variable SPRITES_TOKEN is not set`.

2. Turn on the Steward in `acme/app`, and write the Steward instructions. In one pull request, add the `steward` lines to `.open-ship/config.yml` and add the file `.open-ship/steward.md`. Then merge it. These are the lines for `.open-ship/config.yml`:

   ```yaml
   # .open-ship/config.yml (part): add the steward lines, keep the other lines
   steward:
     mode: manual
   ```

   With `manual`, a session starts only when a person asks for it. When `acme/app` has no `.open-ship/config.yml` yet, also add `review:` with `trigger: once`. A Repo config file replaces the Default Repo config completely, so without these lines the Repo gets no Review when a pull request opens. For the modes `on` and `on-drafts`, see [Turn on the Steward in a Repo](../steward.md#turn-on-the-steward-in-a-repo).

   `.open-ship/steward.md` holds the rules that only the Steward needs. For example:

   ```markdown
   # Steward instructions

   - Start each commit subject with `fix:`, and keep it under 72 characters.
   - Run `npm test` before each push. Push only when all tests pass.
   ```

   The Steward reads this file from the base branch of the pull request, before `AGENTS.md` and `CLAUDE.md`. The Review does not read it (see [Steward instructions](../steward.md#steward-instructions)).

   **Done when:** the `Open Ship Review` Check of the pull request shows a result, and the pull request has no comment that starts with `` **Open Ship**: `.open-ship/config.yml` in this pull request has ``. When it has such a comment, fix each error that the comment lists, and push. The comment then says `` **Open Ship**: `.open-ship/config.yml` in this pull request is valid (at <sha>). `` The default branch of `acme/app` has the `steward` lines and `.open-ship/steward.md`.

3. Open a pull request that breaks a test. For example, change the return value of a function that a test checks. Push a branch, and open a pull request that is not a draft. When the test check fails, add the `open-ship-steward` label to the pull request. A new Repo does not have this label. Create it on the **Labels** page of `acme/app` before you add it.

   **Done when:** the test check of the head commit failed, and the pull request has the `open-ship-steward` label. While the Steward works, the pull request also has the `open-ship-steward-working` label. Do not push to the branch while this label is on.

4. Wait for the Steward push. The Steward works in a Sprite of the `sprites` backend. It fixes the cause of the failing check when the cause is in code that the pull request changes. Then it pushes a commit to the head branch and comments.

   **Done when:** the pull request has a comment that starts with `` **Open Ship Steward** pushed 1 commit to `<branch>`: `` (or `2 commits` and so on). The comment lists the commit, the files that changed, and a `git revert` command under `To undo this push, run:`. The commit subject starts with `fix:`, as `.open-ship/steward.md` asks. The test check passes on the new head commit, and the `open-ship-steward-working` label is gone.

5. Give the Steward an instruction. Comment on the pull request with the trigger phrase and the instruction, for example `@open-ship add a test for an empty list`.

   **Done when:** the comment gets the eyes reaction. When the round ends, the pull request has a new comment that starts with `**Open Ship Steward** pushed`. When the Steward made no change, the comment is `**Open Ship Steward** pushed no change.` with the reason.

6. Stop the session. Comment `@open-ship stop`.

   **Done when:** the comment gets the eyes reaction, the `open-ship-steward` label is gone, and the pull request has the comment `` **Open Ship Steward** stopped: `@open-ship stop` ended the session. It pushes nothing more. Comment `@open-ship steward` to start a new session. ``

7. Comment `@open-ship steward` to start a new session. You are the [Payer](../credentials/personal-sign-ins.md) of the session.

   **Done when:** the comment gets the eyes reaction, and the `open-ship-steward` label is on the pull request again. The pull request has a comment that starts with `**Open Ship Steward** is on this pull request. No check failed on`. When a check failed or the Review left an Important Finding open, the session starts a round for it at once. Then the pull request gets no such comment, and the round ends with a comment that starts with `**Open Ship Steward** pushed`.

8. Add a Sandbox environment with the private npm token. This step is for the Operator. Set the npm token as a Fly secret, with `--stage`:

   ```sh
   fly secrets set NPM_TOKEN=<token> --stage
   ```

   Add the `environments` lines under `sandbox` in `open-ship.yml`:

   ```yaml
   # open-ship.yml (part): add the environments lines under sandbox, keep the other lines
   sandbox:
     backend: sprites
     environments:
       node-private:
         setup: |
           npm config set //registry.npmjs.org/:_authToken "$NPM_TOKEN"
           npm ci
         env: [NPM_TOKEN]
   ```

   Send the Instance config to Fly. Fly then restarts the Machine:

   ```sh
   fly secrets set OPEN_SHIP_CONFIG_YAML=- < open-ship.yml
   ```

   The setup script runs at the start of each round, before the model's first command. Each command in the Sandbox gets `NPM_TOKEN`. Model-written code can read the token and send it out. Give the Sandbox only a token that can read packages (see the warning in [Sandbox environments](../steward/sandbox.md#sandbox-environments)). A Sprite has no image. It starts from the base Sprite of Fly, which has Node.js and git, and the setup script installs what the Repo needs. When your Repo needs other tools, install them in the setup script too. On the `docker` backend, a Sandbox environment names an `image`, and on the `e2b` backend a `template` (see [Sandbox environments](../steward/sandbox.md#sandbox-environments)).

   **Done when:** `fly logs --no-tail` shows `Open Ship listening on`, and `curl https://<app>.fly.dev/healthz` answers `{"status":"ok"}`. When `NPM_TOKEN` is not set, the Instance does not start, and `fly logs --no-tail` shows `sandbox.environments.node-private.env[0]: the environment variable NPM_TOKEN is not set`.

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

The Steward runs in `acme/app` when a person adds the `open-ship-steward` label or comments `@open-ship steward`. It fixes failing checks, does what an instruction asks, and stops at `@open-ship stop` or when a person removes the label. Its commits follow the Steward instructions in `.open-ship/steward.md`. Its rounds run in Fly Sprites, in the Sandbox environment `node-private`, which installs your private npm packages.

## Next

- [Turn on the Steward in a Repo](../steward.md#turn-on-the-steward-in-a-repo): the other modes, the bots that the Steward listens to, and when a session pauses or ends. It also tells how the Steward updates the head branch, and how it works on merge conflicts and Findings.
- [Sprites](../steward/remote-sandboxes.md#sprites): the settings of the `sprites` backend, `network: off` on a Sprite, and the limits and prices of the Fly plans.
- [Sandbox backend](../steward/sandbox.md): the other Sandbox backends, the forms of their Sandbox environments, and the `network` setting.
- [Spend limits](../credentials.md#spend-limits): the Steward Spend limit for a Repo and for one pull request.
- [04: Auto-approve docs changes and gate code changes](04-approve-docs-gate-code.md): the next tutorial.
