# Development

Bun 1.4.5 or later runs the TypeScript source directly. Node is not supported (see [ADR 0010](adr/0010-the-instance-runs-on-bun.md)).

```sh
bun install
bun run test
bun run typecheck
bash test/stack/smoke.sh   # deploys the Instance stack on Docker, checks it, and destroys it (needs Docker, curl and openssl)
```

CI runs on your machine, not on GitHub Actions. Run it before you push:

```sh
bun run ci                  # bun install, typecheck, tests, then the deploy smoke test of the Instance stack on Docker (needs Docker, curl and openssl)
SKIP_SMOKE=1 bun run ci     # with no Docker: install, typecheck and tests only (needs only Bun)
```

With Docker, the tests also run the Steward in the Docker Sandbox, a Sandbox environment in Docker, and a round through a remote Docker host (`tcp://` with TLS, which also needs openssl, and `ssh://`, which also needs sshd). Without Docker, these tests are skipped.

## Patched dependencies

`patches/alchemy@2.0.0-beta.88.patch` changes how Alchemy packs a Redacted value into the environment of a runtime, so the stack state keeps each secret sealed. open-ship-cloud has the same file. When you change the patch or the `alchemy` version, change both repositories together.

`pi-durable-harness` in `package.json` is `@earendil-works/pi-durable` at the version that `@alchemy.run/pi` pins. The Pi harness stores its sessions in the records of that version, so `src/program/rivet-storage.ts` imports its SQLite storage from it. When you change the `@alchemy.run/pi` version, set `pi-durable-harness` to the pi-durable version that it pins.

## Dashboard fixture pages

`scripts/dashboard-fixtures.ts` renders each page of the dashboard in each of its states to static HTML, with fixture data. It needs no Instance, no GitHub and no sign-in. Use it to check a change to the look of the dashboard:

```sh
bun scripts/dashboard-fixtures.ts                 # writes dist/dashboard-fixtures/: one HTML file for each page and state, the assets and index.html
bun scripts/dashboard-fixtures.ts --serve 4400    # also serves the folder on 127.0.0.1:4400, for this machine only
bun scripts/dashboard-fixtures.ts --serve 4400 --host 0.0.0.0   # serves it to the network too, for a browser on another machine
```

The states of each page are in `scripts/dashboard-fixtures/<page>.ts`, one file for each module in `src/dashboard/pages/` except `parts.ts`, which holds the shared parts of the pages. To add a state, add a fixture to the file of its page. The shared fixture data (the clock, the top bar of each sign-in mode, Runs and Spend totals) is in `scripts/dashboard-fixtures/data.ts`.

Take the screenshots at 390px and 1280px wide, with the folder served on port 4400. For example, with [agent-browser](https://github.com/vercel-labs/agent-browser):

```sh
agent-browser set viewport 390 900
agent-browser open http://localhost:4400/pull-requests--runs.html
agent-browser eval "document.documentElement.scrollWidth - document.documentElement.clientWidth"   # 0: no sideways scroll
agent-browser screenshot --full pull-requests--runs-390.png
```

The Impeccable detector checks the stylesheet, the page modules and the rendered pages: `impeccable detect src/dashboard dist/dashboard-fixtures`. `.impeccable/config.json` keeps one ignore: the Geist font, which the design of Open Ship sets.

## Contract tests against real GitHub

`test/github-contract.test.ts` runs the GitHub Forge against a scratch Repo through a test GitHub App. It checks the Forge operations that the fake Forge cannot prove: `getBranchSha`, `getCommitDiff`, `listFiles`, the counts of changed files and commits from `getPullRequest`, `listOpenPullRequestsWithHead`, the review thread queries (with the `mine` mark on each comment), `replyToReviewComment`, `resolveReviewThread`, `unresolveReviewThread`, a Check that moves from `completed` back to `in_progress`, a status change of a completed Check that keeps its output and external ID, a failed check from another app that has no GitHub Actions job, `listSuiteChecks` with the `check_suite.rerequested` delivery of "Re-run all checks", the `check_run.rerequested` delivery of the re-run button, `rerunJob` (only with `OPEN_SHIP_CONTRACT_ACTIONS_JOB`), the `issue_comment.edited` and `.deleted` deliveries (read back through `GET /app/hook/deliveries`), `listOpenPullRequests`, the `push` delivery with the paths that its commits add, `addLabel` and `removeLabel` with the `pull_request.labeled` delivery of the App's own label change, whose sender is a Bot, and `addReaction` with the `eyes` and `confused` reactions. `bun run test` and `bun run ci` skip the file. Run it on your machine only, never in GitHub Actions:

```sh
OPEN_SHIP_CONTRACT_PRIVATE_KEY="<your value>" \
  OPEN_SHIP_GITHUB_CONTRACT=1 bun run test test/github-contract.test.ts
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `OPEN_SHIP_GITHUB_CONTRACT` | (unset) | `1` runs the file. Without it, the file is skipped. |
| `OPEN_SHIP_CONTRACT_PRIVATE_KEY` | (required) | The test GitHub App's private key, as PEM or as base64 of the PEM. |
| `OPEN_SHIP_CONTRACT_APP_ID` | `5941680` | The test GitHub App. |
| `OPEN_SHIP_CONTRACT_REPO` | `kstulgys/open-ship-contract` | The scratch Repo. The App must be installed on it. |
| `OPEN_SHIP_CONTRACT_ACTIONS_JOB` | (unset) | The ID of a failed GitHub Actions job in the scratch Repo, from a workflow job that always fails. With it, the test runs the failed job again and waits for a new attempt of its workflow run. This starts a GitHub Actions run in the scratch Repo. Without it, that test is skipped. |
| `OPEN_SHIP_CONTRACT_USER_TOKEN` | (unset) | A token of a person with write access to the scratch Repo, for example `"$(gh auth token)"`. With it, the test also checks that a thread that a person starts is not `mine`. Without it, that test is skipped. |

The test opens a pull request on a new branch. When it ends, it deletes its comments, closes the pull request and deletes the branch. The `open-ship-steward-working` label stays in the scratch Repo. GitHub keeps the closed pull request, its review and its check runs.

## Contract tests against real E2B

`test/e2b-contract.test.ts` runs the `e2b` backend against real E2B. A Steward round on `e2b` clones the pull request, runs a command, commits, and the Instance pushes the commit to the fake Forge. A second round on an environment with `network: off` shows that a network call fails, that the setup script and the variables of the environment work, and that the E2B key variable is not in the Sandbox environment. It also runs the backend check with the key and with a wrong key. `bun run test` and `bun run ci` skip the file. Run it on your machine only, never in GitHub Actions:

```sh
E2B_API_KEY="<your value>" \
  OPEN_SHIP_E2B_CONTRACT=1 bun run test test/e2b-contract.test.ts
```

Without `E2B_API_KEY`, only the wrong-key check runs. Each test removes the E2B Sandboxes that it starts.

## Contract tests against real Sprites

`test/sprites-contract.test.ts` runs the `sprites` backend against real Fly Sprites. A Steward round on `sprites` gets a code bundle larger than 16 MiB, runs a command, commits, and the Instance pushes the commit to the fake Forge. A second round, on an environment with `network: off`, shows that a network call fails, that the setup script and the variables of the environment work, and that the token variable is not in the Sprite. It also runs the backend check with the token and with a wrong token. `bun run test` and `bun run ci` skip the file. Run it on your machine only, never in GitHub Actions:

```sh
SPRITES_TOKEN="<your value>" \
  OPEN_SHIP_SPRITES_CONTRACT=1 bun run test test/sprites-contract.test.ts
```

Without `SPRITES_TOKEN`, only the wrong-token check runs. At the end, the file removes each Sprite whose name starts with `open-ship-` and that was not there before it started.

`bun run test` runs the `sprites` backend against a fake Sprites API (`test/harness/fake-sprites.ts`). The fake runs each command of a Sprite as a process on the test host, so a whole Steward round runs. It cannot show how real Sprites behave.

## Contract tests against a real Sandbox service

`test/remote-contract.test.ts` runs the `remote` backend against a real service that answers the [Remote Sandbox protocol](steward/remote-sandbox-protocol.md). It runs the same checks as the Sprites contract test: a Steward round with a code bundle larger than 16 MiB that commits and pushes, a round with `network: off` that shows that a network call fails, that the setup script and the variables work and that the token is not in the Sandbox, and the backend check with the token and with a wrong token. `bun run test` and `bun run ci` skip the file. Run it on your machine only, never in GitHub Actions:

```sh
REMOTE_SANDBOX_TOKEN="<your value>" OPEN_SHIP_REMOTE_URL="<base URL of the service>" \
  OPEN_SHIP_REMOTE_CONTRACT=1 bun run test test/remote-contract.test.ts
```

Without `REMOTE_SANDBOX_TOKEN`, only the wrong-token check runs. At the end, the file destroys each Sandbox that was not on the service before it started.

`bun run test` runs the `remote` backend against a fake service (`test/harness/fake-remote-sandboxes.ts`). The fake runs each command as a process on the test host, so a whole Steward round runs. It cannot turn the network off, so the `network: off` contract check fails against it.
