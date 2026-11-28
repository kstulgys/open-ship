# Open Ship

Open Ship is a self-hosted service that reviews, fixes and approves pull requests on a team's GitHub repos, with the team's own model Credentials. One running deployment is an Instance, and one Instance serves one team.

This README is the hosting guide for an Operator. An Instance is one Docker image with one data volume, so it runs on any host that has Docker and a persistent disk: a VPS with Docker Compose, Fly, Railway or Kubernetes.

## What an Instance needs

- One container of the image in this repository (`Dockerfile`). Build it yourself, or use the prebuilt image `ghcr.io/kstulgys/open-ship` after the Operator releases it with `scripts/release.sh` (see "Prebuilt image"). It runs Node 22 as the non-root user `node` (uid 1000).
- One persistent volume, mounted at `/data`. The Instance writes only to this folder: the SQLite storage (`state.sqlite`), the Spend ledger (`spend.sqlite`), the GitHub App keys that `setup` writes, the encrypted Subscription sign-ins (`sign-ins.enc`), the encrypted Personal sign-ins (`personal-sign-ins/`), the Setup token (`setup-token`) until setup ends, and work folders such as `checkouts/`. The image can run with a read-only root file system. The SQLite storage keeps the ID of each handled webhook delivery for 30 days, so that a GitHub redelivery starts nothing twice. Then the Instance deletes the ID, at boot and once a day.
- A public HTTPS URL that forwards to port 3000 in the container. GitHub sends webhooks to `<public URL>/webhooks/github`.
- The Instance config, a YAML file. The image reads it from `$OPEN_SHIP_CONFIG`, which is `/data/open-ship.yml` by default. Start from `open-ship.example.yml`. The file holds no secrets: it names the environment variables or files that hold them.
- On a platform with no file editor, put the whole Instance config in the environment variable `OPEN_SHIP_CONFIG_YAML` in place of the file. When this variable is set, `serve`, `check-config`, `login` and `personal-sign-ins` read the Instance config from it, and do not read `$OPEN_SHIP_CONFIG` or `--config`. A relative path in it, such as `data_dir: ./`, starts at the working directory, which is `/data` in the image. An invalid config in the variable gives the same errors as an invalid file. `setup` does not run while the variable is set, because it cannot write to a variable. It prints the `github` lines to add to the variable.
- A health check for the platform, if it has one: `GET /healthz`. It answers 200 with `{"status":"ok"}` when the SQLite storage answers a read, and 503 with `{"status":"failing"}` when it does not. While the Instance waits for setup (see "Create the GitHub App"), it answers 200 with `{"status":"setup"}`, so that the platform does not restart the Instance. It needs no sign-in and writes no log line.
- The environment variables that the Instance config names, such as the model API keys. `open-ship.example.env` lists the ones that the example config needs.

## Run one replica only

An Instance must run as exactly one container. Do not scale it out, and do not let a deploy start the new container before the old one stops.

The reason is storage. All Run state is in pi-durable on one SQLite file, and pi-durable allows one writer for each storage (ADR 0001). Two containers on the same volume compete for the same Runs. Two containers on two copies of the volume each handle every webhook, so each pull request gets two Reviews, two Checks and two sets of comments.

The settings below keep one replica on each platform: `replicas: 1` in Compose, one Machine with `--ha=false` on Fly, one replica on Railway, and a StatefulSet with `replicas: 1` on Kubernetes.

## Create the GitHub App

There are two ways to create the GitHub App. Both send the same manifest to GitHub, so the app gets the same permissions and events:

- The setup page of the deployed Instance. Use it when you cannot run Docker on your computer, for example on Railway.
- The `setup` command on your computer or on the Instance host.

### On the Instance: the setup page

When the Instance config does not exist, or sets no `github.app_id`, `serve` starts in setup state. In setup state, the Instance answers only `/setup` and `/healthz` (200 with `{"status":"setup"}`). It answers each other path, webhooks too, with 503.

1. Deploy the Instance with no `github` block in the Instance config, or with only `github.base_url` for GitHub Enterprise Server.
2. At start, the Instance makes a Setup token: 32 random bytes in `<data_dir>/setup-token`, mode 0600. It writes the setup URL with the token to the log, such as `http://0.0.0.0:3000/setup?token=<token>`. When `dashboard.public_url` is set, the log uses it. Otherwise, put the public URL of the Instance in place of the host and port. The token stays the same after a restart, until setup ends.
3. Open the setup URL. Without the token, or with a wrong one, the page answers 403. The page takes the public URL from the address in your browser. To change it, or to create the app in an organization, use **Change the settings**.
4. Select **Continue to GitHub**, check the app name, and select **Create GitHub App**. GitHub sends you back to `<public URL>/setup/callback`. The Instance refuses a callback with a state value that does not come from the Setup token, and then writes nothing.
5. The Instance writes the keys to `<data_dir>/github-app/` as `setup` does. When the Instance config is a file that the Instance can write, it sets the `github` keys in that file as `setup` does. When the file does not exist, it creates it from the example, with `data_dir` set to the data folder of setup state (`./data` next to the config file by default). When the Instance config comes from `OPEN_SHIP_CONFIG_YAML` or from a file that the Instance cannot write, the page shows the `github` lines to put in the config. Then it deletes the Setup token file.
6. Restart the Instance, and install the app on your Repos from the link on the page.

When a GitHub App is set, `/setup` answers 404.

### On your computer: `setup`

The `setup` command creates the GitHub App from a manifest, so you do not set permissions, events and the webhook URL by hand. It serves a local page. The page sends you to GitHub with the app settings filled in. After you select **Create GitHub App**, GitHub sends you back to the local page, and `setup`:

- writes the private key, the webhook secret and the OAuth client secret to `<data_dir>/github-app/` (mode 0600), and the app ID, slug, client ID and web URL of the app to `<data_dir>/github-app/app.json`;
- sets `github.app_id`, `github.private_key_file` and `github.webhook_secret_file` in the Instance config, and keeps the comments in the file. When the Instance config does not exist yet, `setup` creates it from the example;
- sets `github.base_url` to the REST API URL when `--github-url` names a URL other than `https://github.com`;
- adds `<public URL>/auth/callback` as the OAuth callback URL of the app, for the dashboard sign-in;
- prints the link that installs the app on your Repos.

The app gets these permissions: actions write, contents write, pull requests write, checks write, issues write, statuses read, merge queues read, members read (organization) and metadata read. It subscribes to these events: `pull_request`, `pull_request_review`, `pull_request_review_comment`, `pull_request_review_thread`, `issue_comment`, `check_run`, `check_suite`, `status`, `push` and `merge_group`.

Options:

| Option | Meaning |
|---|---|
| `--url <URL>` | Required. The public HTTPS URL of the Instance. |
| `--org <org>` | Create the app in this organization. Without it, the app belongs to your personal account. |
| `--name <name>` | The app name. GitHub lets you change it on its page before you create the app. |
| `--config <path>` | The Instance config to update. The default is `$OPEN_SHIP_CONFIG`, then `./open-ship.yml`. |
| `--github-url <URL>` | The web URL of GitHub Enterprise Server. The default is `https://github.com`. With another URL, `setup` also sets `github.base_url`. |
| `--api-url <URL>` | The REST API URL. The default is `https://api.github.com`, or `<github-url>/api/v3` with `--github-url`. When `setup` sets `github.base_url`, it uses this URL. `--api-url` alone does not set `github.base_url`. |
| `--host`, `--port` | Where the local page listens. The defaults are `127.0.0.1` and `3000`. In a container, use `--host 0.0.0.0`. |

The browser must reach the local page at `http://localhost:<port>`, because GitHub sends the browser back to that address. When `setup` runs on a remote host, open an SSH tunnel first: `ssh -L 3000:localhost:3000 <host>`.

After `setup`, install the app on each Repo from the printed link, and add each Repo to `repos:` in the Instance config.

## Check the Instance config

Before the first pull request, check the config:

```sh
open-ship check-config --config open-ship.yml
```

`check-config` validates the Instance config, including `repo_defaults` (see "Default Repo config"), and makes one small test call for each Credential that a Model role names. It prints each Credential as `working` or `failing`, with the provider error, or as `unused` when no Model role names it. It exits with code 1 when one fails. With Personal sign-ins on and the fallback `none`, a Credential pays for nothing. So `check-config` makes no test call on it and prints it as `not tested`. Such a Credential does not cause exit code 1. Then it prints the Model role that each Agent uses. Only the `lens` role is required. A role that is not mapped uses the model of another role: `verifier` and `steward` use `lens`, and `deep_verifier` uses `verifier`. For example, `Steward uses Model role lens (no steward role)`. Then it prints the Personal sign-in settings (see "Personal sign-ins"): `off`, or the fallback and, for each Model role, the model for each provider in its `personal` map. It makes no test call on a Personal sign-in. Last, it checks the Sandbox backend: it starts one Sandbox of the default Sandbox environment, runs `git --version` in it and removes it. It prints `working` with the git version, or `failing` with the error, and a failure gives exit code 1. `--skip-sandbox` leaves this step out, for example on a computer that cannot reach the Docker daemon. With Docker Compose, run `docker compose run --rm open-ship check-config`.

When `OPEN_SHIP_CONFIG_YAML` is set, `check-config` checks the Instance config in that variable, and the first line says so: `Instance config from the environment variable OPEN_SHIP_CONFIG_YAML is valid. The config file is not read.` To check a running Instance, call `GET /healthz` on its public URL (see "What an Instance needs").

## Credentials

A Credential pays for model calls. There are two types:

- **API key** (recommended). Name the environment variable that holds the key:

  ```yaml
  credentials:
    anthropic:
      type: api_key
      env: ANTHROPIC_API_KEY
  ```

- **Subscription sign-in**. Open Ship uses a model subscription that you already pay for. Read the terms risk below first.

### Sign in to a model subscription

> **Terms risk.** Anthropic's consumer terms limit how Claude Pro/Max sign-ins can be used in third-party and automated tools. Other providers have similar rules for their consumer plans. Open Ship is an automated service on a server, so a Subscription sign-in can break those terms, and the provider can then limit or close your account. When that risk matters to you, use an API key.

1. Set `OPEN_SHIP_SIGN_IN_KEY` to a long random secret, for example the output of `openssl rand -base64 32`. This key encrypts the sign-ins on the data volume. Keep it with your other secrets. To use a different variable, set `sign_in_key_env` in the Instance config.
2. Run the login command with the same Instance config and environment as `serve`. With Docker Compose, run `docker compose run --rm open-ship login <provider>`. In a running container, run `docker exec -it <container> node /app/src/cli.ts login <provider>`.

   ```sh
   open-ship login anthropic --config open-ship.yml
   ```

   | Provider | Subscription | On a server without a browser |
   |---|---|---|
   | `anthropic` | Claude Pro/Max | Choose "Copy code login", open the URL on any computer, and paste the code. |
   | `openai-codex` | ChatGPT Plus/Pro (Codex) | Choose the device code login, and enter the code at the URL it shows. |
   | `github-copilot` | GitHub Copilot | Leave the Enterprise domain blank for github.com, then enter the device code. |
   | `openrouter` | OpenRouter | Open the URL, then paste the URL that your browser was sent to. This stores an OpenRouter API key. |

   The maintainers tested Open Ship with these 4 providers. `login` also accepts the other OAuth providers of pi-ai.

3. Name the sign-in in the Instance config, and map a Model role to it. The provider of the Model role must be the provider of the sign-in.

   ```yaml
   credentials:
     claude:
       type: subscription
       provider: anthropic
   model_roles:
     lens:
       provider: anthropic
       model: claude-haiku-4-5
       credential: claude
   ```

4. Run `open-ship check-config`.

The sign-ins are in `<data_dir>/sign-ins.enc`, encrypted with AES-256-GCM. When an access token expires, Open Ship refreshes it before the next model call and writes the new token under a lock, so Runs at the same time refresh it once. The Instance does not start when the config names a Subscription sign-in and the key variable is not set, when the key cannot decrypt the file, or when no sign-in is stored for the provider. If you lose the key, delete the file and sign in again.

### Personal sign-ins

With Personal sign-ins, each Member connects their own model subscription on the dashboard. The Member who causes a Run is its Payer, and the Payer's subscription pays for the Run:

- A Review that a Member asks for with `@open-ship review`: the commenter. After `@open-ship review always`, the commenter also pays for the Reviews on later pushes.
- A Steward session: the person who added the `open-ship-steward` label or commented `@open-ship steward`, for every round of the session. An instruction from another person does not change the Payer.
- An automatic Review, a Review that a Policy starts for `open-ship/code_review`, a custom Classifier run, and a Steward session that the Repo config starts: the person who opened the pull request.

A pull request that a bot opened gives no Payer to these automatic Runs. Runs with no Payer, and Runs whose Payer has no working Personal sign-in, use the fallback (see "Fallback" below): by default the Instance Credential of each Model role. A Run keeps its Payer until it ends, also after a restart.

> **Terms risk.** When an automated service uses a consumer subscription, this can break the terms of the provider, also when each person pays only for their own work. The "My sign-in" page tells each Member this before they connect.

1. Turn on the dashboard (see "Dashboard"). Members connect their sign-ins there.
2. Set the sign-in key, as for a Subscription sign-in: `OPEN_SHIP_SIGN_IN_KEY`, or the variable that `sign_in_key_env` names. The same key encrypts the Personal sign-ins.
3. Add `personal_sign_ins` to the Instance config. Give each Model role that Personal sign-ins pay for a `personal` map: for each provider, the model that the role calls on a sign-in of that provider.

   ```yaml
   personal_sign_ins: {}
   model_roles:
     lens:
       provider: anthropic
       model: claude-haiku-4-5
       credential: anthropic
       personal:
         anthropic: claude-haiku-4-5
         openai-codex: gpt-5.6-luna
   ```

4. Run `open-ship check-config`.

The `personal` map accepts only providers whose sign-in works from a server: `anthropic` (the Member pastes a code), `openai-codex` and `github-copilot` (device codes). The Instance does not start when `personal_sign_ins` is set and the `dashboard` block or the key variable is missing, or when a `personal` map names an unknown provider or model, or a provider with no such sign-in. A Model role with no model for the provider of the Payer's sign-in uses the fallback: with `instance`, its calls use the Instance Credential of the role, and the Spend limits apply to the Run; with `none`, the Run does not start (see "Fallback").

A Member opens "My sign-in" on the dashboard (`/me/sign-in`) and selects a provider. The page offers only the providers that the `personal` maps name. Each provider has its own sign-in flow:

| Provider | Subscription | Flow on "My sign-in" |
| --- | --- | --- |
| `anthropic` | Claude Pro/Max | Paste a code. The page links to the sign-in page of Anthropic. Sign in there, copy the code that Anthropic shows, and paste it into the field on the page. |
| `openai-codex` | ChatGPT Plus/Pro | Device code. The page shows a code and a URL. Open the URL, sign in, and enter the code. The page reloads until the provider accepts the code. |
| `github-copilot` | GitHub Copilot | Device code, as for `openai-codex`. The sign-in is for github.com. |

When the sign-in is complete, the page shows the provider, the time of connection and the state. A Member has one sign-in flow at a time: the page refuses a second flow until the first one ends. "Cancel the sign-in" stops a flow. Open Ship cancels a flow that waits more than 15 minutes. A restart of the Instance stops a sign-in that is not complete, and the Member must start it again. A new connection replaces the earlier one, also when it is for a different provider. "Disconnect" deletes the Member's sign-in file and cancels a sign-in flow that is in progress. The Runs that start after this use the fallback. These requests are the only writes of the dashboard: each one needs the session cookie and a CSRF token of that session.

Each Member's sign-in is in its own file, `<data_dir>/personal-sign-ins/<login>.enc`, named by the lower-case GitHub login. The format and the lock are the same as for `sign-ins.enc`, so a refresh for one Member never blocks the sign-in of another. The Operator holds the key and can decrypt every Personal sign-in. A Member whose GitHub login changes must connect again. Model calls stay in the Instance process, so the Sandbox never gets a Personal sign-in.

Each Run shows who paid for its model calls, in a payer line: "Paid by @<login> (<provider> subscription)" when a Personal sign-in paid, "Instance Credential" when the Instance Credential paid, or "Not paid: …" when the fallback is `none` and the Run did not start. The line is in the Check details of a Review, in the comments of a Steward session, beside each Classifier answer in the Approvals Check, and on the Run page of the dashboard. On the Spend page, "My Spend" shows the tokens that your own Personal sign-in paid for in the month, by Agent and Repo.

#### Fallback

`personal_sign_ins.fallback` sets what happens when the Payer of a Run has no working Personal sign-in, and when a Run has no Payer (for example, a pull request that a bot opened):

- `instance` (the default): the Instance Credential of each Model role pays.
- `none`: the Instance Credential never pays. The Run does not start and makes no model call. Open Ship posts one comment on the pull request that names the Payer and links to "My sign-in". The Review Check ends neutral with the same text. A Steward session posts only the comment. For Classifier runs, Open Ship posts one comment for each head commit, and the Approvals Check shows the Classifier as `error`. With no Payer, the comment says that no Member pays for the Run. A Run also does not start when the Payer's sign-in works but one of its Model roles has no model for the provider of that sign-in; then the comment names that role.

```yaml
personal_sign_ins:
  fallback: none
```

The link in the comment is `<public_url>/me/sign-in`. Set `dashboard.public_url`, or the comment has only the path `/me/sign-in`.

#### When the provider rejects a sign-in

The provider can reject a Personal sign-in, for example when the Member signed out of all sessions, or when another program used the same refresh token. Open Ship counts a refresh as rejected only when the provider answers with the OAuth error `invalid_grant`, `refresh_token_reused`, `invalid_token` or `unauthorized_client`, or with HTTP 401. Then the Run ends: Open Ship posts one comment that names the Member and links to "My sign-in", and the Check of a Review ends neutral. "My sign-in" shows the state `needs reconnect`. Until the Member connects again, the Runs of that Member use the fallback.

To fix this, the Member opens "My sign-in" and connects the subscription again. Do not use the same sign-in in a second program, such as a local agent: Codex refresh tokens change at each refresh, so one of the two programs loses its sign-in.

A usage limit of the plan, and any other refresh error (for example a bare HTTP 400 or 403, or a timeout), does not change the state. The Run reports the provider error as it reports other model errors, and the Review Check says that the Review did not finish.

When a model call fails, the Review Check and the Steward comment name the error: its class (for example `Authentication error` or `Rate limit error`) and the provider message. Open Ship removes anything that looks like a key, a token or a password from the message before it posts it. Run `check-config` to test each Credential.

#### List and remove Personal sign-ins

Use these commands in a shell on the Instance host. They need the sign-in key variable.

```sh
open-ship personal-sign-ins list --config open-ship.yml
open-ship personal-sign-ins remove <login> --config open-ship.yml
```

`list` prints one line for each Member who has a Personal sign-in: the login, the provider, the time of connection (ISO 8601, UTC) and the state (`working` or `needs-reconnect`). It prints no token.

`remove` deletes the Personal sign-in of a Member, for example when a person leaves the team. A running Instance sees the change at once: the next Run of that Member pays as for a Member with no Personal sign-in. `remove` exits with code 1 when the Member has no Personal sign-in.

Both commands also work when the Instance config has no `personal_sign_ins`, so you can remove the files after you turn Personal sign-ins off. With Docker Compose, run `docker compose run --rm open-ship personal-sign-ins list`.

## Turn on Review in a Repo

An Instance starts Runs only on the Repos that `repos` in the Instance config lists. An entry `acme/*` connects every Repo of the `acme` organization where the GitHub App is installed, also Repos made later. Each connected Repo also needs a Repo config: the file `.open-ship/config.yml` on the base branch of its pull requests. A Repo without this file gets no automatic Runs, so it is safe to connect a Repo before you write the file. Start from `repo-config.example.yml`.

### Default Repo config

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

### Review instructions

A Review follows `REVIEW.md` and the agent instruction files `AGENTS.md` and `CLAUDE.md`. Open Ship reads them from the base branch, at the root and in each parent folder of a changed file. A file in a folder applies to the files in that folder and below it. Write in them what the Review must check, what it must skip, and how to rate Severity. A pull request that changes one of these files does not change its own Review.

Open Ship leaves out the instruction files in a folder with one of these names, and in each folder below it: `test`, `tests`, `__tests__`, `testdata`, `fixtures`, `__fixtures__`, `golden`, `corpus`, `snapshots`, `__snapshots__`, `example`, `examples`, `sample`, `samples`, `demo`, `demos`, `generated`, `vendor`, `third_party`, `third-party`, `thirdparty`, `node_modules`, `bower_components`, `external`, `extern`, `deps`, `godeps`, `pods`, `carthage`, `site-packages`, `contrib`. A name matches the whole folder name at any depth, in any case: `Tests/` is left out, and `integration-tests/` is not. Test, example, generated and third-party code thus cannot change the Review. The root files and the files that the root `REVIEW.md` includes are never left out.

Open Ship reads at most 20,000 characters from one file and 60,000 characters from all files together, from the root down. It also reads only the 30 folders nearest the root. When a limit cuts text, the review summary and the Check details say which file was cut.

To keep the instructions in several files, write a line that holds only `@<path>` in the root `REVIEW.md`, for example `@docs/review/security.md`. Open Ship then reads the file at that path from the Repo root. It reads the file from the base branch too, so a pull request cannot change an included file for its own Review. The rules for includes are:

- The root `REVIEW.md` includes at most 8 files. An `@` line in another `REVIEW.md` or in an included file is plain text.
- Included files count toward the limits of 20,000 characters for one file and 60,000 characters for all files. Open Ship reads an included file whole or not at all.
- Open Ship leaves out a file that is missing on the base branch, a file past a limit, and each `@` line after the eighth. The Check details name each file that it left out.
- Included files are not protected files. Approvals treats a change to one like a change to any other file.

### Earlier Findings

Each Finding shows an ID after its Severity, such as `f-1a2b3c4d`. The ID comes from a hash of the Review Run and the Finding, so it does not change when the Instance restarts. A Finding that a later Review still finds keeps the ID of its open thread. The Approvals Command `@open-ship approvals resolve <id>` names Findings by these IDs (see [Finding resolution](#finding-resolution)).

Each Review follows up the open threads of the Findings that earlier Reviews posted. When a push fixed a Finding, the Review resolves its thread. When the problem is still there, the thread stays open and the Review does not post the Finding again. Reply in the thread to explain why a Finding is wrong: the next Review reads the reply, and when the reply holds, it does not report the Finding again. The thread stays open, but later Reviews do not read it again until it gets a new reply.

## Turn on Approvals in a Repo

Approvals reads a Policy: the file `.open-ship/approvals.yml` on the default branch of the Repo. When that file does not exist, Open Ship reads `.open-ship/approvals.yaml`. A Repo with a Policy gets an "Open Ship Approvals" Check on each pull request. Open Ship reads the Policy only from the default branch, so a pull request cannot change the rules that judge it. When a pull request changes the Policy, Open Ship posts a comment that lists each error in the new file, and the Check fails until the errors are fixed.

```yaml
version: 1
mode: observe            # or enforce
rules:
  - purpose: Docs changes are routine
    paths: ["docs/**", "*.md"]
    verdict:
      open_ship: approves
  - purpose: Payments code needs a payments owner who did not write it
    paths: ["src/payments/**", "!src/payments/fixtures/**"]
    verdict:
      open_ship: comments
      seats:
        - count: 1
          from: ["acme/payments", "!pr/authors"]
```

- `mode`: start with `observe`. In Observe mode the Check ends neutral, its title starts with "(observe mode)", and Open Ship never approves. In `enforce` mode the Check passes, fails or waits.
- `paths`: glob patterns from the Repo root. `*` matches inside one folder, `**` matches any number of folders, `?` matches one character, and a pattern that ends in `/` matches the whole folder. `{a,b}` matches one of its texts, for example `src/{web,api}/**`; one `{...}` cannot hold another. `[ab]`, `[a-z]` and `[!a]` match one character of a set inside one folder name, for example `src/[ab]*.ts`. A pattern that starts with `!` excludes. The last pattern that matches a path decides.
- `verdict.open_ship`: `approves` (Open Ship may approve), `comments` (Open Ship never approves) or `blocks` (the Check fails). The strictest Verdict of the Rules that apply wins.
- `verdict.seats`: a number of people, or a list of `{count, from}`. `from` is a People list: `humans`, `bots`, `everyone`, `nobody` (no one; the Seat is never filled), a login (write `@nobody` for a user with that login), `org/team`, `bot:<name>`, `pr/authors` (every commit author and the opener) and `pr/opened_by`. An entry that starts with `!` removes people, for example `!pr/authors`. A bot's approval fills only a Seat whose People list names bots with `bots` or `bot:<name>`; `everyone` does not let a bot fill a Seat.

Only approvals of the head commit count, and only from people with write access. A bot's approval counts with no write access check, and only in a Seat whose People list names bots. A Rule can keep the approvals of the earlier head commit after a push with `reuse` (see [Reuse after a push](#reuse-after-a-push)). A person with write access who opens a pull request fills one Seat, unless the People list excludes the authors. One approval fills at most one Seat of a Rule.

A file that no Rule covers asks nobody, and Open Ship does not approve a pull request that has one. When every Rule that applies says `approves` and every Seat is filled, Open Ship posts an approving review. Open Ship dismisses that review when a new commit is pushed, unless each Rule that applies keeps its approvals with `reuse`.

When GitHub refuses to dismiss Open Ship's approval in Enforce mode, the Check waits with the title "Open Ship's approval still stands; dismiss it", and its summary names the review. Dismiss that review on the pull request: Open Ship then evaluates the Policy again. Each evaluation also tries the dismissal again, and the Check shows the result of the Policy when the approval is gone.

### Conditions and overrides

A Rule can have an `if` condition, and a list of `override` entries. The Rule applies only where its paths match and its `if` is true. A file that a Rule covers, where no Rule applies, fails the Check with the title "No rule applies to <path>". Overrides are read from the top, and the first one whose `if` is true is chosen: each Verdict field that it writes (`open_ship`, `seats`, `max_age`) replaces the Rule's.

```yaml
  - purpose: Code needs two people, or one after a clean Review
    paths: ["src/**"]
    verdict: { open_ship: comments, seats: 2 }
    override:
      - if: "pr/files_changed > 50"
        verdict: { open_ship: blocks }
      - if: "open-ship/code_review = pass AND pr/diff_lines <= 200"
        verdict: { seats: 1 }
```

A condition is `true`, `false` or a text. It compares a fact with `=`, `!=`, `<`, `<=`, `>` or `>=`, and joins comparisons with `AND` or `OR`. One level holds only one of the two; use parentheses to mix them. A condition is at most 4,096 characters long, with at most 8 levels of parentheses. A Rule has at most 16 overrides, and a Policy at most 128.

- `pr/files_changed`, `pr/files_added`, `pr/files_removed`, `pr/diff_lines`: counts over the whole pull request. `rule/files_changed`, `rule/files_added`, `rule/files_removed`: counts over the files that the Rule's paths match. A renamed file counts as added at its new path and as removed at its old path. Compare a count with a whole number or with another count.
- `ANY pr/authors`, `ALL pr/authors`: every commit author and the opener. `ANY pr/approved_by`, `ALL pr/approved_by`: the people with write access who approved the head commit; an author or a bot never counts. Compare with `=` or `!=` and a People list entry, or a list in brackets: `ALL pr/authors = [acme/payments, 'renovate[bot]']`. Put a login with special characters, and an entry that starts with `!`, in single quotes. On an empty list, `ANY` and `ALL` are false with `=` and true with `!=`. `pr/approved_by = empty` is true when nobody approved.
- `pr/opened_by`: the person who opened the pull request, compared with a People list entry.
- `pr/base`: the base branch, compared with a pattern in single quotes or a list of them: `pr/base = 'release/**'`.
- `open-ship/diff`: the built-in Diff Classifier. It compares the diff of the head commit with the diff of the last head commit that Approvals evaluated, and answers `trivial`, `same_intent` or `different`, least first, so all six operators compare: `open-ship/diff <= same_intent`. See [Reuse after a push](#reuse-after-a-push).
- `open-ship/code_review`: the built-in Classifier. It is `pass` when the Review of the head commit left no Important Finding open, and `fail` otherwise. A condition that reads it starts that Review when none exists, but only where the Repo config allows an automatic Review: the Repo has a Repo config, its `review.trigger` is not `manual`, and the pull request is not a draft and not from a fork. Elsewhere the Classifier has no result until a person comments `@open-ship review`. The Policy is evaluated again when the Review ends. A Review counts against the Review Spend limit. A Finding that a person resolved with a Command stops counting only for a Rule whose `findings.resolution` names that person (see [Finding resolution](#finding-resolution)). A call such as `open-ship/code_review(level=deep)` asks for a Review level (see [Classifier inputs](#classifier-inputs)).
- `open-ship/code_review.severity`: the worst Severity of the Findings that are still open, on the scale `none` < `nit` < `important`. Pre-existing Findings do not count. All six operators compare the places on the scale, for example `open-ship/code_review.severity <= nit`. It reads the same Review as `open-ship/code_review`.

Parts that read only facts are evaluated first, so a fact that settles a condition starts no Review. While the Review runs, the Check waits with the title "Waiting on open-ship/code_review", and Open Ship does not approve. The title of a call with input values shows them, for example "Waiting on open-ship/code_review(level=deep)". An override that reads a Review that is still running, or that ended with no result, stops the reading of the overrides: the Rule's own Verdict holds. A Rule whose own `if` needs a Review that ended with no result fails the Check with the title "A classifier had no result".

When a Rule reads a Classifier, Open Ship posts one comment on the pull request that lists each Classifier result and the Policy state, and it edits that comment at each evaluation. When the Check waits on an open Important Finding, and a Steward session runs on the pull request, Open Ship wakes the session to look at the open Important Findings, once per head commit. In the same way, when another answer of a custom Classifier would change the Check result, Open Ship gives the session the Classifier's question and answer, once per head commit. Only enforce mode wakes the Steward. A Check that waits only on people does not wake the Steward.

### Finding resolution

A person with write access can resolve Findings with no code change: `@open-ship approvals resolve <id> [<id>...]` takes 1 to 8 Finding IDs of the pull request. Open Ship resolves the thread of each Finding and evaluates the Policy again. A Command with more than 8 IDs, a text that is not a Finding ID, or an ID that is no Finding of the pull request resolves nothing, and Open Ship replies with the reason. In a Repo with no Policy, Open Ship resolves the threads and replies once that the resolution changes no Approvals result.

A Finding resolution counts only for a Rule whose `findings.resolution` names the person who resolved the Finding. For that Rule, the Finding no longer counts toward `open-ship/code_review` and `open-ship/code_review.severity`, or toward `repo/<name>.severity` for a Finding of a custom Classifier. A Rule with no `findings.resolution` lets nobody resolve: the thread is resolved, but no answer changes.

```yaml
  - purpose: Code needs two people, or one when no Important Finding is open
    paths: ["src/**"]
    verdict: { open_ship: comments, seats: 2 }
    override:
      - if: "open-ship/code_review = pass"
        verdict: { seats: 1 }
    findings:
      resolution:
        - if: "finding/severity = nit"
          from: [humans]
        - from: [acme/leads]
```

`findings.resolution` is one of these:

- A People list, such as `[acme/leads, "!pr/authors"]`. It applies to every Finding.
- `nobody`: nobody can resolve a Finding for the Rule.
- A map from Classifier names to People lists, such as `{open-ship/code_review: [acme/leads]}`. A Classifier that the map does not name lets nobody resolve its Findings.
- A list of `{if, from}` sets. For each Finding, the first set whose `if` is true gives the People list. The last set has no `if`, and only the last set. The `if` of a set can read `finding/severity`, the Severity of that Finding (`nit` or `important`, on the scale `none` < `nit` < `important`), and the facts of the pull request, but no Classifier. No other condition can read `finding/severity`.

### Custom Classifiers

A custom Classifier asks a model one question about a pull request. Define it in `.open-ship/classifiers/<name>/def.yml` on the default branch. The name has lower-case letters, digits and `_`, at most 64.

```yaml
version: 1
description: How risky is this change to ship?
model: classifier            # a Model role of the Instance config
prompt: |
  Rate how risky this change is to ship.
  high: it touches sign-in, billing or a data migration.
  medium: it changes behavior that a user can see.
  low: anything else. When two levels fit, pick the higher one.
outputs:
  risk: { type: ordinal, values: [low, medium, high] }
budget: { time: 300, cost: 2 }   # seconds and US dollars; default 600 and 10
tools: [code]                    # optional: code, findings and comment (see below)
```

- `description`: the question, at most 1000 characters. Write it in one line where you can; Open Ship checks only the length. The model receives the question with its instructions. In Enforce mode, when the Approvals Check does not pass and another answer would change the Check result, a running Steward session also receives the question.
- `prompt`: the instructions that tell the model how to answer. Write it in `def.yml` or in `prompt.md` beside it, not in both.
- `outputs`: one or more typed answers. `criteria` is one word of `values` with no order (compare with `=` and `!=`). `ordinal` is one word of `values`, least first (all six operators compare the places on the scale). `numeric` is a whole number from `min` to `max`. An output can also have a `description` for the model. The words `true`, `false`, `error`, `incomplete` and `complete` cannot name an output or be an answer. The word `severity` cannot name an output.
- `budget`: a run that takes longer than `time` stops with the result `error`. A run that costs more than `cost` stops with the result `incomplete`, and so does a run that ends with no valid answer.
- `tools`: what the model can use besides the diff. `code` reads the head commit with read, grep, find and ls. `findings` and `comment` post on the pull request; see [Classifier Findings and comment](#classifier-findings-and-comment).

A Rule reads the answer as `repo/<name>` (a Classifier with one output) or `repo/<name>.<output>`, for example `"repo/change_risk <= medium"`. `repo/<name> = error` and `repo/<name> = incomplete` are true when the run ended with that result. The Policy cannot be used when it reads a Classifier that has no definition, an output that does not exist, or a word that the output never answers. A Policy reads at most 16 custom Classifiers.

A missing answer works as for `open-ship/code_review`: an override that needs it stops the reading of the overrides, unless an override above it reads `= error` or `= incomplete`, and a Rule whose own `if` needs it fails the Check with the title "A classifier had no result". An override on `= error` or `= incomplete` must not ask for less than the Rule's own Verdict: a run with too much to read can end with no answer.

Open Ship runs a Classifier when a condition needs its answer, and it keeps the answer for the head commit. A changed definition runs it again. While it runs, the Check waits with the title "Waiting on repo/<name>". Classifier runs count against the Approvals Spend limit. At the limit, a Classifier has the result `error`. A run that GitHub errors stop, after the same retries as a Review, also has the result `error`. For a run with the result `error` or `incomplete`, the Check summary and the results comment show why the run ended, for example "no result (error): the run did not finish: <error>".

`advisory` on a Rule lists Classifiers that run where the Rule's paths match and decide nothing. Their answers show in the results comment and in the Check summary. A Rule with `advisory` can leave out `verdict` (and then has no `if` and no `override`): it covers no file and asks nobody.

```yaml
  - purpose: Try the risk rating before a Rule reads it
    paths: ["src/**"]
    advisory: [repo/change_risk]
```

A pull request that changes a Classifier definition gets a comment that lists its errors, and its Check fails with the title "This change breaks a policy file" until the errors are fixed.

`run` at the top of the Policy sets how the custom Classifiers of one evaluation run. With `sequential` (the default), one Classifier runs at a time: the next one starts when the one that runs has its answer. The built-in Diff Classifier `open-ship/diff` does not wait for them: it runs at once. With `parallel`, Open Ship starts every custom Classifier of each Rule whose paths match a changed file at the same time, also the ones that a condition would not read, so the Check finishes sooner and can cost more. After a push, a Classifier whose answer `reuse` keeps does not start again: Open Ship decides the `reuse` condition first, and the Classifier runs only when its answer is not kept.

```yaml
version: 1
mode: enforce
run: parallel            # or sequential, the default
```

### Classifier Findings and comment

Two Classifier tools let the model explain its answer on the pull request.

- `findings`: the model posts open Findings as review threads, in the same format as a Review: the Severity, the Finding ID and the text, on a line of the diff. Each thread also names the Classifier. A Classifier has at most 16 open Findings on a pull request; Open Ship refuses a seventeenth. The model sees its earlier Findings on the pull request, and a later run can resolve one of them or open a resolved one again. It cannot change the Findings of a Review or of another Classifier.
- `comment`: the model posts one comment of at most 5,000 characters. Open Ship refuses a longer text. Each later run edits the same comment in place.

Open Ship posts what the model asked for when the model is done. A Rule reads the open Findings of a Classifier with the `findings` tool as `repo/<name>.severity`, on the scale `none` < `nit` < `important`, as `open-ship/code_review.severity` reads the Findings of the Review. Pre-existing Findings do not count. A call with input values, such as `repo/review_bot(area=web).severity`, reads only the Findings of the run with those values: each set of input values keeps its own Findings and its own limit of 16 open Findings. `approvals resolve` takes the ID of a Classifier's Finding too, and `findings.resolution` decides whether that resolution counts, for example `{repo/review_bot: [acme/leads]}`.

```yaml
# .open-ship/classifiers/review_bot/def.yml
version: 1
description: Is this change ready to ship?
model: classifier
prompt: Judge the change. Post a Finding for each problem you see.
outputs:
  ready: { type: criteria, values: [yes, no] }
tools: [code, findings, comment]
```

```yaml
    override:
      - if: "repo/review_bot.severity < important"
        verdict: { seats: 1 }
```

Outside text must not make Open Ship post. On a fork pull request, and when the author of the pull request has no write access, a run posts no Finding and no comment, and `repo/<name>.severity` has no result: it is an error, so a condition that reads it fails closed, as for any Classifier with no result. In Observe mode a run keeps only the `findings` and `code` tools, so it posts no comment. The Policy cannot be used when it reads `repo/<name>.severity`, or names `repo/<name>` in `findings.resolution`, for a Classifier that has no definition or no `findings` tool.

### Locals and use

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

### Nested Policies

A Nested Policy is a Policy in `.open-ship/approvals.yml` (or `.open-ship/approvals.yaml`) of a folder below the Repo root, for example `services/billing/.open-ship/approvals.yml`. With it, the team that owns a folder writes the Rules for that folder. Open Ship reads Nested Policies only in a Repo that has a root Policy, and only from the default branch.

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
- One "Open Ship Approvals" Check covers the whole pull request. Its summary names the Nested Policy of each Rule that applies.
- Each Nested Policy is a protected file. A pull request that changes a Nested Policy gets the comment that lists the errors of the new file, as for the root Policy, and the Check fails with the title "This change breaks a policy file" until the errors are fixed.
- A change to a Policy can remove a local that a Nested Policy below it uses. So a pull request that changes the root Policy or a Nested Policy also checks the Nested Policies below it that the pull request does not change. Open Ship lists the files of the head commit to find them, and reads each of them. Each one that uses a local that it does not write itself is checked with the locals at the head commit. Its errors go in the same comment, each one after the name of its file, and the Check fails with "This change breaks a policy file". When GitHub cannot list every file of the head commit (a very large Repo), the Check fails with that same title.
- Open Ship looks for a Policy file in each folder above a changed file. A pull request that changes files in many folders makes more GitHub API calls.

### How old a result may be

`max_age` in a `verdict` (of a Rule or of an override) limits how old an approval or a Classifier answer may be. It is a whole number and one unit, `s`, `m`, `h` or `d`, from `1m` to `83d`: for example `24h` or `7d`. Of the Verdicts that apply, the shortest `max_age` wins. The age counts from the time of each approval (a review or `@open-ship approve`) and of each Classifier answer: for `open-ship/code_review`, the time when the Review completed, and for `open-ship/diff`, the time when the Diff Classifier answered. The opener's own Seat does not get old, and neither does a `trivial` answer of `open-ship/diff`, which needs no model. A Review or an answer that Open Ship stored before it recorded these times does not get old either.

```yaml
  - purpose: Infrastructure needs a fresh approval
    paths: ["infra/**"]
    verdict: { open_ship: comments, seats: 1, max_age: 1d }
```

An approval or an answer older than `max_age` stops counting. When that changes the result, the Check fails with the title "Results are older than the policy allows", its summary names the old results, and Open Ship takes back its own approval. Open Ship evaluates the Policy again when the next result gets too old, with no event needed. A new approval counts again, and `@open-ship approvals rerun` gets new Classifier answers. Open Ship does not run a Classifier again by itself.

On a pull request from a fork, no Classifier answer counts, `open-ship/code_review` included, until a person with write access vouches for the head commit with `@open-ship approvals rerun <full sha>`. Until then the Check waits with the title "Waiting on a maintainer to vouch for this commit", and no custom Classifier runs.

### Reuse after a push

A push gives the pull request a new head commit, and only approvals of the head commit count. `reuse` on a Rule keeps approvals and Classifier answers of the earlier head commit when its condition is true. The earlier head commit is the last head commit that Approvals evaluated.

```yaml
  - purpose: Code needs two people; a rebase keeps their approvals
    paths: ["src/**"]
    verdict: { open_ship: approves, seats: 2 }
    reuse:
      seats: "open-ship/diff <= same_intent"
      repo/change_risk: "open-ship/diff = trivial"
```

- `seats: <condition>`: the approvals that counted on the earlier head commit fill the Rule's Seats again. This includes `@open-ship approve` comments and approvals that the earlier push kept.
- `<classifier>: <condition>`: the answer of `open-ship/code_review` or `repo/<name>` on the earlier head commit counts again, and the Classifier does not run. A changed Classifier definition keeps no answer.
- A condition with no key, such as `reuse: "open-ship/diff = trivial"`, keeps both the approvals and the answers of every Classifier that the Rule reads.
- `reuse: false` keeps nothing.

`open-ship/diff` answers `trivial` when the new diff adds and removes the same lines as the earlier one, for example after a clean rebase. This needs no model call. Otherwise the `classifier` Model role compares the two diffs and answers `same_intent` (the same change, for example a rebase that fixed a conflict) or `different`. This Diff Classifier run counts against the Approvals Spend limit, as a custom Classifier run does, and its answer shows in the Check summary. On the first head commit that Approvals evaluates there is nothing to compare, and the answer is `different`. An earlier diff longer than 200,000 characters is not kept, and the answer is `different` unless the lines are the same.

A `reuse` condition with no answer keeps nothing: at the Approvals Spend limit, or when the Diff Classifier run has no result, the approvals of the earlier head commit do not count. While the Diff Classifier runs, the Check waits with the title "Waiting on open-ship/diff". A dismissed approval is never kept, and neither is an approval that the same person replaced with a later review.

An override can have `reuse` too, in the same forms as a Rule: `seats: <condition>`, `<classifier>: <condition>`, a condition with no key (both), `false`, or `unset`, which removes the Rule's `reuse`. The override's `reuse` replaces the Rule's key by key: each key that it writes wins, and the Rule's other keys still hold. `false` and `unset` keep nothing. Its Classifier keys keep the answers that the override's own `if` reads, because Open Ship reads that condition to choose the override. Its `seats` key keeps approvals when the override is chosen. An override can have `reuse` and no `verdict`.

Open Ship's own approving review follows `reuse` too. After a push, Open Ship keeps its approval of the earlier head commit when the Policy still lets it approve and each Rule that applies keeps its approvals. While a `reuse` condition waits on the Diff Classifier, Open Ship neither keeps nor dismisses its approval. After a push that is not kept, Open Ship dismisses its approval.

### Classifier inputs

A Classifier can declare inputs, so that one Classifier serves several Rules. A Rule sets an input with a call: the Classifier name, then the inputs in parentheses.

```yaml
# .open-ship/classifiers/change_risk/def.yml
inputs:
  depth: { min: 1, max: 5, default: 1, merge: max, description: How closely to read the change }
  area: { values: [web, api, billing], default: web }
```

```yaml
# .open-ship/approvals.yml
      - if: "repo/change_risk(depth=3, area=billing) <= medium"
```

- An input has `values` (words) or `min` and `max` (whole numbers), and a `default`, which is required. A run gets the default for each input that a call does not give. A call with no parentheses gets every default. An input can have a `description`. The model receives each input value of its run, with the description.
- A call gives each input once, in any order. When the Classifier has several outputs, name the output after the parentheses: `repo/change_risk(depth=3).risk`.
- `merge` tells Open Ship what to do when calls ask for different values:

| `merge` | Calls that differ become |
|---|---|
| none (the default) | one run for each value |
| `left`, `right` | one run with the word that comes first or last in `values` |
| `min`, `max` | one run with the smaller or the larger number |
| `list` | one run with each word that a call asks for. Only here can a call or the `default` give a list, such as `repo/scan(scope=[web, api])` |

- The calls of each Rule whose paths match a changed file merge before a run starts: the calls in its `if` and in its overrides, whatever the conditions say. An `advisory` entry calls the Classifier with every default. When a Classifier has several inputs, only calls that give the same value to each input with no `merge` share a run.
- Each run is its own Classifier run, with its own answer, and each run counts against the Approvals Spend limit. Give an input a `merge` unless each value needs its own answer. List `values` from the lightest to the most thorough and write `merge: right` (`max` for a number), so that the most thorough call sets the run.
- The Check summary and the results comment show each call with its answer, for example `repo/change_risk(depth=3)`: risk = low.
- The Policy cannot be used when a call gives an input that the Classifier does not declare, a word that is not in `values`, a number outside `min` to `max`, or a list to an input that does not merge with `list`. A Policy can ask for at most 32 Classifier runs. Open Ship counts the runs that the calls of all Rules make together: calls that merge count as one run, and `open-ship/code_review` counts as one run.

`open-ship/code_review` takes one input, `level` (`quick`, `standard` or `deep`), which merges as `right`. For example, `"open-ship/code_review(level=deep) = pass"` asks for a Review at the Deep level. When a Rule whose paths match a changed file names a level, each read of `open-ship/code_review` on that pull request reads one Review, at the deepest level that a Rule names. A Review of the head commit at a lower level does not count. Open Ship then starts a Review at the asked level, or at the Repo config level when that level is deeper. The same conditions apply as for any Review that a Policy starts. The new Review writes the same "Open Ship Review" Check. When no Rule names a level, a Review at any level counts.

### Approvals Commands

People with write access can comment these Commands on a pull request:

- `@open-ship approve`: fills a Seat for you on the latest commit, as an approving review would. `@open-ship approve <sha>` fills it on the named commit only. Edit or delete the comment to take the approval back.
- `@open-ship approvals rerun`: runs the custom Classifiers and the Diff Classifier of the head commit again, and evaluates the Policy again. `@open-ship approvals rerun <full sha>` also vouches for that commit of a fork pull request.
- The re-run button on the "Open Ship Approvals" Check: works as `@open-ship approvals rerun` on the head commit. It does not vouch for a fork commit. "Re-run all checks" does the same for the Approvals Check, and starts a Review for the Review Check.
- `@open-ship approvals resolve <id> [<id>...]`: resolves 1 to 8 Findings by their IDs, such as `f-1a2b3c4d`, and evaluates the Policy again. The resolution counts only where the Rule's `findings.resolution` names you. See [Finding resolution](#finding-resolution).

Each Command gets the eyes reaction when Open Ship takes it, and the confused reaction when Open Ship refuses it, as for the Review Commands. `approvals resolve` with one ID that is not known resolves nothing and gets the confused reaction.

### Protected files

A change to a protected file always needs one person with write access who is not an author, whatever the Policy says, and Open Ship never approves it. The protected files are the Policy and each Nested Policy (both file names), the Classifier definitions in `.open-ship/classifiers/`, the Steward instructions file `.open-ship/steward.md`, `REVIEW.md`, `CODEOWNERS`, `.gitattributes`, `.gitmodules`, symlinks and submodule pointers.

GitHub counts Open Ship's approving review as one approval. In branch protection, require the "Open Ship Approvals" Check, require at most one approval, and turn on "Dismiss stale pull request approvals when new commits are pushed". Put larger Seat counts in the Policy.

An evaluation that GitHub errors end gets the same retries as a Review. Then the Check fails with the title "Approvals did not finish: <error>", so that nothing passes without the Policy. In Observe mode it ends neutral. A push, a review or `@open-ship approvals rerun` evaluates the Policy again.

### Policy limits

Open Ship refuses a Policy past one of these limits, with an error that names the limit. They are the limits of Claude Ship.

| What | At most |
|---|---|
| Size of the Policy file | 448 KiB |
| Rules in a Policy | 512 |
| Path patterns in a Rule | 256 |
| Characters in a `purpose` | 1,000 |
| Seats that one `seats` value asks for | 16 |
| `{count, from}` sets in one `seats` value | 8 |
| Entries in a People list | 1,024 |
| Teams in a People list | 10 |
| Locals in a Policy | 512 |
| Names in one `use` | 8 |
| Classifier runs that a Policy asks for | 32 |
| Overrides in a Policy | 128 |
| Custom Classifiers that a Policy reads | 16 |
| Policy files that hold the changed files of one pull request (the root Policy and the Nested Policies) | 1,024 |
| Size of those Policy files together | 8 MiB |

For a pull request that changes a Policy, the two Policy file limits also count the changed Policies and the Nested Policies below them at the head commit. For a change to the root Policy, that is each Policy file of the Repo.

### Large pull requests and shared head commits

- A pull request with 2,000 or more changed files fails the Check with the title "Change too large to evaluate". Open Ship does not read its diff and does not approve it.
- A pull request with more than 250 commits fails the Check with the title "Too many commits to tell who wrote it" when a Seat that applies excludes the authors (`!pr/authors`), the Seat that protected files add included. GitHub lists the authors of 250 commits at most, so Open Ship does not guess who wrote the rest.
- When another open pull request in the Repo has the same head commit, the Check is neutral with the title "Withheld: another open pull request has the same head commit", and Open Ship does not approve. An approval of a commit would count for each of those pull requests. The title is the same in Observe mode. When one of the pull requests closes or gets a new head commit, Open Ship evaluates the others again.

In Observe mode the first two titles start with "(observe mode)" and the Check ends neutral.

### Merge queues

A branch with a merge queue tests a merge group commit before it merges: the base branch with the changes of one or more queued pull requests. When branch protection requires the "Open Ship Approvals" Check, the merge group commit needs that Check too. Open Ship posts it there as the Merge queue stamp:

- "Stamped for merge queue" (success) when the Approvals Check of each pull request in Enforce mode passes. A pull request whose Approvals Check is in Observe mode does not count.
- "Not stamped: the Approvals Check of #<n> does not pass" (failure) when one or more of them waits, fails or has no Approvals Check. The Check summary lists each pull request with the title of its Approvals Check.
- "Not stamped: no pull request found in this merge group" (failure) when Open Ship finds no pull request in the merge group and the root Policy is in Enforce mode.
- "(observe mode) Stamped for merge queue" (neutral) when no pull request in the merge group is in Enforce mode. A merge group with no pull request gets it when the root Policy is in Observe mode.

A merge group holds the pull request it names and each pull request ahead of it in the queue. Open Ship reads the queue to find them, so the app needs the merge queues read permission. A Repo with no Policy gets no stamp.

A GitHub App made before Open Ship posted the Merge queue stamp must get two changes in the app settings (Permissions & events): set **Merge queues** to read, and subscribe to the **Merge group** event. Then accept the new permission on each installation. Without them, Open Ship gets no `merge_group` event, and a merge queue waits for the "Open Ship Approvals" Check on each merge group commit until it times out.

### Policy changes

A push to the default branch can add, change or remove a Policy file (the root Policy or a Nested Policy), or a file under `.open-ship/classifiers/`. Each such push starts a Policy change Run for the Repo, so that no open pull request keeps a Check from the old Policy:

1. Open Ship sets the Approvals Check of each open pull request to wait, with the title "Policy changed: not evaluated yet".
2. Open Ship evaluates each of those pull requests again with the new Policy, one at a time. Nobody needs to push or comment.

For example, after a change from `mode: observe` to `mode: enforce`, the neutral Observe mode Checks become Enforce mode results.

A Classifier answer counts again when the head commit and the Classifier definition did not change, so the Classifier does not run again. A Classifier whose definition changed runs again. A push that changes no Policy file and no Classifier definition starts no Policy change Run. When GitHub cannot list all the changed files of a push (2,048 commits or more), Open Ship starts the Run. A redelivered push starts no second Run.

When the push removes the root Policy, Open Ship evaluates nothing: each Approvals Check from before completes neutral with the title "No Policy", and a pull request with no Approvals Check gets none. With `agents.approvals: off`, a push changes no Check.

The GitHub App must subscribe to the **Push** event, which `setup` turns on.

## Turn an Agent off

To stop one Agent on the whole Instance, for example in an incident, set it to `off` in the Instance config and restart the Instance:

```yaml
agents:
  review: on
  steward: off
  approvals: on
tips: on
```

Each Agent is `on` by default. An Agent that is off starts no Runs. A Command for it (`@open-ship review`, `@open-ship steward` or the `open-ship-steward` label, `@open-ship stop` and its aliases, a Steward instruction, `@open-ship approve`, `@open-ship approvals ...`), and the re-run button of the Review Check or the Approvals Check, get one comment per pull request that says the Operator turned it off. With `approvals: off`, Open Ship posts no Approvals Check and no Merge queue stamp, and never approves; an Approvals Run that waits for `max_age` ends when it wakes, and a closed pull request starts no evaluation. With `review: off`, a Policy that reads `open-ship/code_review` gets no Review, so that Classifier has no result. A Steward session that runs when you turn the Steward off is not stopped: comment `@open-ship stop` on its pull request. That Command still ends the session, and the one comment says so.

`tips: off` stops the tip comments on draft and fork pull requests. Answers to a person, such as the comment for an Agent that is off, are not tips and still post.

## Spend limits

Open Ship records the Spend of each model call in `<data_dir>/spend.sqlite`: the tokens and the estimated cost in US dollars, against the Run, the Agent, the Repo and the calendar month (UTC). The cost comes from the price list of the model in pi-ai. A call on a Subscription sign-in records tokens and no cost, so it never counts toward a Spend limit. A call on a Personal sign-in also records tokens and no cost, and the login of the Payer. The Spend limits do not stop a Run that a Personal sign-in pays for, unless one of its Model roles has no model for the provider of that sign-in: with `fallback: instance`, that role's calls use the Instance Credential, so the Spend limits apply to the Run.

Two kinds of limit apply, both in US dollars:

- `spend_limit` in the Instance config: the most Spend for the whole Instance in one calendar month. When it is reached, all Agents stop.
- `spend_limits` in the Repo config: the most Spend for each Agent in the Repo in one calendar month (`review`, `steward`, `approvals`), and the most Steward Spend for one pull request over all of its Steward sessions (`steward_per_pull_request`).

A limit is reached when the Spend is at the limit or above it, so a limit of 0 turns the Agent off. Open Ship records the Spend after each model response, and checks the limits before a Run starts, between the steps of a Run and after each model response. A model response that reaches a limit is the last one: the agent does not make its next model call. A Run at a limit stops and posts a short comment on the pull request that names the limit. A Steward session is different at a monthly limit (`spend_limit` or `spend_limits.steward`): it does not end, it is Paused (see "Turn on the Steward in a Repo"). `steward_per_pull_request` ends the session. A Classifier run posts no comment of its own. The Classifier has the result `error`, and the Approvals results comment shows it. When the limit stopped a Classifier run that had started, the results comment also names the limit. A Review that stops completes its Check as neutral, with the title "Stopped: Spend limit reached". The monthly totals start again at 0 on the first day of each month (UTC). A model call that is in progress when a limit is reached ends before the Run stops, so the Spend can go a little above the limit.

Before a Review starts, Open Ship also compares the Spend left under each limit that applies (`spend_limit` and `spend_limits.review`) with the expected cost of one Review: the mean cost of the last 10 completed Reviews of the same Review level in the Repo. When the Spend left is lower, the Review does not start, so it cannot stop halfway at the limit. Its Check completes as neutral with the title "Skipped: Spend left is below the cost of one Review", and Open Ship posts one comment that names the limit. Only Reviews that ran their Lenses count toward the expected cost: a reused Review, a stopped Review and a Review with no cost (a Personal or Subscription sign-in paid for all of it) do not. A Repo with no earlier Review at that Review level has no expected cost, and its Review starts as before. A Review that a Personal sign-in pays for in full is never skipped. A request that starts no Review is not compared and is never skipped: a webhook that GitHub sends again, an event for a head commit whose Review already ran, `@open-ship review` while a Review of the head commit runs, and a push whose unchanged diff reuses the earlier Review, which costs nothing. Re-running the Skipped Check starts the Review again on the Review Check of the head commit, and Open Ship compares the Spend left with the expected cost again. When a Policy starts a Review for `open-ship/code_review` and Open Ship skips it, the Classifier has no result.

## Turn on the Steward in a Repo

The Steward keeps a pull request green and mergeable. It fixes failing checks, resolves merge conflicts, fixes Important Findings and answers review comments in a Sandbox, and pushes new commits to the head branch. One Steward session runs for each pull request. Between events it sleeps and makes no model calls.

`steward.mode` in the Repo config sets when a session starts:

- `off` (default): never. A person who asks gets one comment that says the Steward is off.
- `manual`: when a person with write access adds the `open-ship-steward` label or comments `@open-ship steward` (or its alias `@open-ship watch`).
- `on`: as `manual`, and also when a pull request opens, reopens or is marked ready for review. A push to an open pull request with no session also starts one, so pull requests that were open before you set the mode get a session at their next push. A push starts a session at most once on each pull request, and never on a pull request where a person stopped a session with `@open-ship stop` or by removing the label.
- `on-drafts`: as `on`, and also on draft pull requests.

`steward.authors.include` and `steward.authors.exclude` limit the sessions that `on` and `on-drafts` start by themselves. An author can opt one pull request out: with `<!-- open-ship-steward-disable -->` in the pull request description, `on` and `on-drafts` start no session on it. The label and the Command still start one. In a Repo with no Repo config file and no Default Repo config, the label and the Command still start a session. With `agents.steward: off` in the Instance config, no session starts in any Repo (see "Turn an Agent off").

A session wakes on a failing check, a push, a Command, a push to the base branch, a review comment, a Review with an Important Finding, and an Approvals Check that a custom Classifier holds. It works on each item once:

- A failing check of the head commit: it fixes the cause when it is in code that the pull request touches.
- A merge conflict with the base branch: it merges the base branch into the head branch, resolves the conflicts and pushes the merge commit. It refuses to push a file that still has a conflict marker.
- An open Important Finding of Open Ship's Review: it pushes a fix, and the next Review resolves the thread. An Important Finding that is only in the Review body ("Findings outside the diff") counts too. Nit and Pre-existing Findings do not wake it.
- A custom Classifier whose answer holds the Approvals Check in enforce mode (see "Custom Classifiers"): it pushes a change when a commit can change the answer, for example a missing test.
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

A GitHub App made before the Steward handled merge conflicts must also subscribe to the `push` event (app settings, Permissions & events), so that a push to a base branch reaches the session.

The Steward can run a failed GitHub Actions job again when the log shows a flaky failure, such as a timeout or a network error. It calls the Instance tool `rerun_failed_job` with the check name, and the Instance runs the failed job again with the app token. The Sandbox gets no token. The Instance runs each job again at most once for each head commit, and refuses a check that GitHub Actions did not run. When the job fails again, the next round looks at the failure, and it cannot run the job again. A GitHub App made before this feature must also get the `actions` write permission (app settings, Permissions & events, Repository permissions, Actions: Read and write). After you save the change, accept the new permission on each installation. Without it, GitHub refuses the re-run and the round reads the error.

People with write access can steer it:

- `@open-ship <instruction>`: the next round does what the comment asks, for example `@open-ship rename the helper to parseConfig`. On a pull request with no running session, Open Ship replies that no session took the instruction and says how to start one.
- `@open-ship stop`, or removing the `open-ship-steward` label: the session ends at once. A push that the session tries after this is refused. `@open-ship steward stop`, `@open-ship unwatch` and `@open-ship watch stop` are aliases of `@open-ship stop`.

`@open-ship steward` gets the eyes reaction when Open Ship starts the session or the session runs already. An instruction and `@open-ship stop` get the eyes reaction when a running session takes them. Each gets the confused reaction when the Steward is off, and an instruction or `stop` also gets it when no session runs. `@open-ship steward` also gets it when a Spend limit stops the start, and when the Steward refuses the pull request. The Steward refuses a closed pull request and a fork. It also refuses a pull request that a bot opened, or whose author has no write access.

Two labels show the session on the pull request:

- `open-ship-steward`: Open Ship adds it when a session starts, by the Repo config, the label or a Command, and removes it when the session ends.
- `open-ship-steward-working`: Open Ship adds it when a round starts and removes it when the round ends, also after an error. Do not push to the head branch while it is on.

GitHub makes each label in the Repo the first time Open Ship adds it. Open Ship's own label changes do not start or end a session. When GitHub refuses a label change, Open Ship writes a log line and the session goes on.

When the Instance Spend limit or the Repo `spend_limits.steward` limit for the month stops a round, or stops a round before it starts, the session is Paused. It does not end:

- It posts one comment that names the limit and says what wakes it, removes the `open-ship-steward-working` label and keeps the `open-ship-steward` label.
- A push, a comment, a Command or a failing check wakes it. When the limit allows Spend again, for example in the next month or after a person raises the limit, it works on the failing checks, conflicts, Findings, review comments and instructions that it holds. When the limit still holds, it sleeps again and posts no new comment.
- `@open-ship stop` and removing the label end a Paused session at once, and it ends after 7 days with no activity, as a session that waits.

A later pause, after a round ran, posts a new comment.

A session also ends when the pull request closes, after 7 days with no activity, at the Steward Spend limit of the pull request (`spend_limits.steward_per_pull_request`, see "Spend limits"), and when a round fails with an error. It posts a comment that says why, except on a closed pull request. After an error, the comment gives the error message, and the session removes its Sandbox. Comment `@open-ship steward` to start a new session.

### Steward instructions

The Steward follows `.open-ship/steward.md`, `AGENTS.md` and `CLAUDE.md` from the base branch, in that order. Write in `.open-ship/steward.md` the rules that only the Steward needs, for example how to write commit messages or which tests to run before a push. The Review does not read this file. Open Ship reads these files only at the root of the Repo, and at most 20,000 characters from each file. A pull request that changes one of these files does not change how the Steward works on it. `.open-ship/steward.md` is a protected file (see "Protected files").

## Sandbox backend

A Steward session runs model-written commands in a Sandbox. `sandbox.backend` in the Instance config selects where the Sandbox runs:

- `docker` (default): one container for each round of a Steward session, from the image of its Sandbox environment (the image needs git). `sandbox.memory` and `sandbox.cpus` set its limits. The container gets the code as a git bundle and has no Forge token. Of the Instance environment, it gets only the variables that its Sandbox environment names. The network is on unless the Sandbox environment turns it off.
- `e2b`: one E2B Sandbox for each round of a Steward session, from the E2B template of its Sandbox environment. It is for a platform with no Docker daemon, such as Railway. See "E2B".
- `local`: a folder in `<data_dir>/sandboxes` on the Instance host. It does not isolate anything. Model commands run as the Instance user, so they can read the data folder, the GitHub App private key and the Instance environment. It passes the variables of the Sandbox environment, runs its setup script and ignores its image. It cannot turn the network off. Use it only for development and tests.

`serve` and `check-config` refuse the `local` backend unless the Instance config opts in:

```yaml
sandbox:
  backend: local
  allow_unsafe_local: true
```

With the opt-in, `serve` logs a warning at each start.

### Sandbox environments

A Sandbox environment is what a Sandbox starts with: an image, a setup script, environment variables and network access. The Instance config defines named environments, and a Repo config selects one by name:

```yaml
# Instance config
sandbox:
  backend: docker
  default_environment: default
  environments:
    node-private:
      image: node:22-bookworm
      # Runs in the checkout at the start of each round, before the model's first command.
      setup: |
        npm config set //registry.npmjs.org/:_authToken "$NPM_TOKEN"
        npm ci
      # Names of variables in the Instance environment. Each command in the Sandbox gets them.
      env: [NPM_TOKEN]
      # on (default) or off. off gives the container no network.
      network: on
```

```yaml
# .open-ship/config.yml
steward:
  environment: node-private
```

- Without `steward.environment`, a Repo gets `sandbox.default_environment`. Its default is `default`.
- The environment `default` always exists. The old `sandbox.image` key sets its image; without the key, the image is `node:22-bookworm`. You can also define `environments.default` yourself, but not together with `sandbox.image`.
- An environment with no `image` uses `node:22-bookworm`. On the `e2b` backend, an environment names a `template` in place of an `image` (see "E2B").
- A variable that an environment names must be set when `serve` and `check-config` start.
- When the setup script fails, the round ends: the Steward posts a comment with the end of its output and runs no model. Files that the setup script adds, such as `node_modules`, stay out of the Steward's commits.
- The Repo config check comment lists a `steward.environment` that the Instance config does not define. A Steward round on such a Repo config posts an error comment and runs no model.
- `check-config` prints each environment with the names of its variables, never their values.

**Warning:** model-written code can read every secret of a Sandbox environment and send it out. The network is on by default, and a setup script or a test can also send a value out. Give an environment only scoped, low-risk secrets, such as a read-only package registry token, and never a token that can push code or change settings. The Forge token never enters a Sandbox. It is an installation token that Open Ship makes at run time, and no environment variable holds it. The GitHub App keys, the webhook secret, the dashboard client secret, the sign-in key, the API key of each Credential, the remote Docker host settings and the E2B API key also never enter a Sandbox: `serve` and `check-config` refuse an environment that names one of their variables (ADR 0005, ADR 0006).

### Docker socket

The image has the docker CLI. To use the `docker` backend from the image, give the container the Docker socket of the host. `compose.yaml` mounts `/var/run/docker.sock` and adds the group that owns it (`DOCKER_GID`, default 999; find it with `stat -c %g /var/run/docker.sock`). The Docker socket gives root on the host to any process that can write to it. Only the Instance process uses it: model commands run inside the Sandbox containers and do not see it. Hosts with no Docker daemon (Fly, Railway, most Kubernetes clusters) cannot start Sandbox containers themselves. On such a host, give the `docker` backend a remote Docker host.

### Remote Docker host

The `docker` backend can use a Docker daemon on another host, such as a VM with Docker, when the Instance runs on a platform with no Docker daemon (see [ADR 0006](docs/adr/0006-sandboxes-off-the-instance-host.md)). Set `sandbox.docker_host` to an `ssh://` or a `tcp://` URL:

```yaml
sandbox:
  backend: docker
  # The docker CLI connects with ssh and runs "docker system dial-stdio" on the host.
  docker_host: ssh://deploy@docker.example.com
  # The private key of that user, with mode 0600. Without it, ssh uses its default keys.
  docker_ssh_key_file: /data/docker-ssh-key
```

```yaml
sandbox:
  backend: docker
  # TLS is required.
  docker_host: tcp://docker.example.com:2376
  # A folder with the TLS client files of the daemon: ca.pem, cert.pem and key.pem.
  docker_cert_dir: /data/docker-certs
```

- A relative path is relative to the Instance config file. A `unix://` URL also works, for a Docker socket at another path.
- `serve` and `check-config` refuse a `tcp://` host without `docker_cert_dir`, `docker_cert_dir` with a host that is not `tcp://`, `docker_ssh_key_file` with a host that is not `ssh://`, and these keys with the `local` or `e2b` backend.
- Only the Instance's own docker commands get these settings. For them, the Instance sets `DOCKER_HOST`, and for `tcp://` also `DOCKER_TLS_VERIFY` and `DOCKER_CERT_PATH`. Without `docker_host`, those commands get the Docker variables of the Instance environment, as before.
- The TLS files and the SSH key never enter a Sandbox. The backend sends the code into the container with `docker cp` and uses no bind mount from the Instance file system, because a remote daemon cannot see it. `serve` and `check-config` refuse a Sandbox environment that names `DOCKER_HOST`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH`, `DOCKER_CONTEXT` or `DOCKER_CONFIG`.
- The image has an SSH client. For `ssh://`, the Instance keeps an ssh wrapper and a `known_hosts` file in `<data_dir>/docker-ssh`. The wrapper runs ssh with `StrictHostKeyChecking=accept-new`: ssh trusts the host key that it gets on the first connection with no check, records it, and refuses a host key that changes after that. To trust the host key before the first connection, put its line in `<data_dir>/docker-ssh/known_hosts`.
- The Sandbox containers and their images are on the remote host, and `sandbox.memory` and `sandbox.cpus` apply there.

**Warning:** a user who can reach a Docker daemon has root on its host. Use a host that runs only the Sandboxes, and give the SSH key or the TLS client files only to the Instance.

### E2B

The `e2b` backend runs each round of a Steward session in an [E2B](https://e2b.dev) Sandbox. It needs no Docker daemon, so it works on Railway, Fly and Kubernetes (see [ADR 0006](docs/adr/0006-sandboxes-off-the-instance-host.md)). Make an E2B API key in your E2B account and put it in the Instance environment:

```yaml
sandbox:
  backend: e2b
  e2b:
    # The variable that holds the E2B API key. Default: E2B_API_KEY.
    api_key_env: E2B_API_KEY
    # Only for a self-hosted E2B. Default: E2B's own service.
    # domain: e2b.example.com
  environments:
    default:
      # An E2B template ID or name. The template needs git. Default: base.
      template: base
    node-private:
      template: open-ship-node
      setup: |
        npm ci
      env: [NPM_TOKEN]
      # off turns off the internet access of the E2B Sandbox.
      network: off
```

- A Sandbox environment names an E2B `template` in place of an `image`. Make a template with the tools that a Repo needs, as you make an image for the `docker` backend. An environment with no `template` uses E2B's `base` template.
- `serve` and `check-config` refuse `image` and `sandbox.image` on the `e2b` backend, `template` on the other backends, `sandbox.e2b` on the other backends, and an unset key variable.
- `sandbox.memory` and `sandbox.cpus` do not apply: the template sets the size of the Sandbox. `serve` and `check-config` refuse them on the `e2b` backend.
- The setup script, the variables of the Sandbox environment and `network` work as on the `docker` backend. `network: off` turns off the internet access of the E2B Sandbox.
- The Sandbox gets the code as a git bundle and gives the new commits back as a git bundle. The Instance pushes them with the app token, as on the `docker` backend (ADR 0003).
- Commands run as `root` in `/workspace`. An E2B Sandbox lives for at most one hour after the last time the Instance used it. While a round uses the Sandbox, the Instance extends this time before a command, at most once in 10 minutes, and every 10 minutes while a coding tool session is open. E2B also limits the whole life of a Sandbox by plan: one hour on the Hobby plan and 24 hours on the Pro plan. When E2B removed the Sandbox, the next round makes a new one.
- Only the Instance's own E2B calls use the key. `serve` and `check-config` refuse a Sandbox environment that names the key variable, on each backend.
- `check-config` starts one E2B Sandbox of the default Sandbox environment, runs `git --version` in it and removes it. A wrong key prints `failing` with the E2B error.

**Warning:** model-written code in the Sandbox can read every variable of its Sandbox environment and send it out, as on the `docker` backend (ADR 0005). E2B runs the Sandbox, so E2B can see the code and those variables. The E2B API key can start more Sandboxes on your account and so cost money: give it only to the Instance.

## Dashboard

The dashboard is a web page on the same port as the webhooks. It only reads, except for "My sign-in" (see "Personal sign-ins"). It shows:

- the Runs of each Repo and pull request, with their status and Spend. The Runs list shows the newest 50 Runs on each page, with a link to the older Runs. The JSON answer gives the path of the next page in `next`;
- the Findings that each Review posted, and the Steward pushes with their commits;
- a live view of each Run: the model output and the tool calls as they stream, for each Lens, verifier or Steward round;
- the Spend for each Agent and each Repo in a calendar month (UTC). The totals count only the Repos you can read. Calls on a Subscription sign-in or a Personal sign-in show tokens only;
- the Review page (`/review`): for each Repo you can read and each calendar month (UTC), the number of Reviews, the Findings by Severity, the Findings that a later Review resolved, and the average cost of one Review. A Review counts in the month when it started. A resolved Finding counts in the month of the Review that resolved its thread. The average cost counts only the Reviews with a cost, so a reused Review and a Review that a Personal or Subscription sign-in paid for in full do not count. Select the month as on the Spend page. The JSON answer has the same numbers;
- with Personal sign-ins, the payer line of each Run, and "My Spend": the tokens that your own Personal sign-in paid for.

To turn the dashboard on, add `dashboard` to the Instance config (see `open-ship.example.yml`):

```yaml
dashboard:
  organization: acme
  client_id: Iv1.0123456789abcdef        # from <data_dir>/github-app/app.json
  client_secret_file: /data/github-app/client-secret
  public_url: https://open-ship.example.com
```

People sign in with GitHub, through the OAuth flow of the GitHub App. A person can sign in only when they are a member of `organization`.

The GitHub App must be installed on `organization`, because GitHub lets the app check the membership only in an organization where the app is installed. Create the app with `setup --org <organization>`, then install it on that organization. Without `--org`, `setup` makes a private app of your personal account, and GitHub does not let a private app be installed on an organization. Without the installation, each person sees "Membership not confirmed", members and owners too. Each person sees only the Runs of connected Repos where they have read access. Open Ship asks GitHub for the permission again after one minute. A sign-in lasts 12 hours, and the next sign-in checks the membership again. The session cookie is signed with a key in `<data_dir>/dashboard/session-key`, so a restart does not sign people out.

GitHub sends people back to `<public_url>/auth/callback`. `setup` adds this callback URL to the GitHub App. For an app that you made before, add the callback URL in the app settings on GitHub.

The dashboard cannot change settings or start Runs: it answers only GET and HEAD requests (ADR 0002). The one exception: with Personal sign-ins on, "My sign-in" takes POST requests to connect or disconnect the Member's own Personal sign-in (ADR 0004). The live view uses a WebSocket at `/live`. After a reconnect or a restart of the Instance, the page connects again and shows the current state of the Run. Streamed text reaches storage within about 1 second, so a crash can lose the last second of streamed text from the view.

## Prebuilt image

The prebuilt image is on the GitHub container registry at `ghcr.io/kstulgys/open-ship`, for `linux/amd64` and `linux/arm64`. The Operator releases it with `scripts/release.sh` (see below). You can also build the image from source with the `Dockerfile` (see "VPS with Docker Compose"), or release it to your own account. A release has a version tag, such as `ghcr.io/kstulgys/open-ship:0.1.0`, and moves the `latest` tag to it. Deploy a version tag, so that a restart does not change the version. The prebuilt image has no Instance config of yours. Put the Instance config on the data volume as `/data/open-ship.yml`, or in `OPEN_SHIP_CONFIG_YAML`.

To release an image to your own account or organization, run `scripts/release.sh` on your computer. The repository does not use GitHub Actions. First sign in to ghcr.io with a token that has the `write:packages` scope:

```sh
gh auth refresh -s write:packages
gh auth token | docker login ghcr.io -u <github user> --password-stdin
scripts/release.sh <owner> <version>              # CI, build, push
scripts/release.sh --no-push <owner> <version>    # CI and build only, no push
```

- The script runs `scripts/ci.sh` first. When CI fails, it stops and pushes nothing.
- Then it builds the image for `linux/amd64` and `linux/arm64` with `docker buildx`, and pushes `ghcr.io/<owner>/open-ship:<version>` and `ghcr.io/<owner>/open-ship:latest`. It writes `<owner>` in lowercase, because ghcr.io takes only lowercase names.
- With `--no-push`, it runs CI and builds for both platforms, and pushes nothing.
- With no owner or no version, it prints the usage line and does nothing.

The build for a second platform needs QEMU on the computer, such as `docker run --privileged --rm tonistiigi/binfmt --install arm64` on an amd64 computer. It also needs a buildx builder for more than one platform: the Docker Desktop builder, the containerd image store, or `docker buildx create --use`. GitHub makes a new package private. To let Railway or another host pull the image with no credentials, set the package visibility to public in the package settings on GitHub.

## VPS with Docker Compose

`compose.yaml` runs one Instance with the data folder `./data` on the host.

1. Clone this repository on the VPS and build the image:

   ```sh
   git clone https://github.com/kstulgys/open-ship.git && cd open-ship
   docker compose build
   ```

2. Make the data folder, owned by uid 1000 (the `node` user in the image):

   ```sh
   mkdir data && sudo chown 1000:1000 data
   ```

3. Put the model API keys in `.env`:

   ```sh
   cp open-ship.example.env .env    # then edit .env
   ```

4. Create the GitHub App. Open an SSH tunnel for port 3000 from your computer, then run this on the VPS and open `http://localhost:3000` in your browser:

   ```sh
   docker compose run --rm -p 3000:3000 open-ship setup --url https://open-ship.example.com --host 0.0.0.0 --org acme
   ```

   `setup` creates `data/open-ship.yml` from the example. Edit it: set the Model roles, the Credentials and `repos:`.

5. Start the Instance:

   ```sh
   docker compose up -d
   docker compose logs -f open-ship    # "Open Ship listening on http://0.0.0.0:3000"
   ```

6. Put a reverse proxy with HTTPS (Caddy, nginx, Traefik) in front of port 3000, at the URL that you gave to `setup`.

To deploy a new version, run `git pull && docker compose up -d --build`. Compose stops the old container before it starts the new one.

## Fly

On Fly, keep the Instance config in your own copy of this repository as `open-ship.yml`. The image build copies it to `/app/open-ship.yml`. Use `private_key_env` and `webhook_secret_env` for the GitHub App keys, and store the keys as Fly secrets.

1. Create the GitHub App on your own computer with Docker. A named volume keeps the keys until you copy them:

   ```sh
   docker build -t open-ship .
   docker run --rm -p 3000:3000 -v open-ship-setup:/data open-ship setup --url https://<app>.fly.dev --host 0.0.0.0 --org acme
   ```

   Copy `github.app_id` from the output into `open-ship.yml`.

2. Add `fly.toml`:

   ```toml
   app = "<app>"
   primary_region = "ams"

   [env]
     OPEN_SHIP_CONFIG = "/app/open-ship.yml"

   [[mounts]]
     source = "open_ship_data"
     destination = "/data"

   [http_service]
     internal_port = 3000
     force_https = true
     auto_stop_machines = "off"
     auto_start_machines = false
     min_machines_running = 1
   ```

   Keep the Machine running (`auto_stop_machines = "off"`): a Run continues in the background after the webhook that started it.

3. Create the volume, set the secrets and deploy one Machine:

   ```sh
   fly volumes create open_ship_data --size 1
   fly secrets set ANTHROPIC_API_KEY=<key> \
     GITHUB_APP_PRIVATE_KEY="$(docker run --rm -v open-ship-setup:/data --entrypoint cat open-ship /data/github-app/private-key.pem)" \
     GITHUB_WEBHOOK_SECRET="$(docker run --rm -v open-ship-setup:/data --entrypoint cat open-ship /data/github-app/webhook-secret)"
   fly deploy --ha=false
   docker volume rm open-ship-setup
   ```

To deploy the prebuilt image (see "Prebuilt image") in place of a build of your copy, add `[build]` with `image = "ghcr.io/kstulgys/open-ship:<version>"` to `fly.toml`. The prebuilt image has no `open-ship.yml` of yours, so put the Instance config in a Fly secret: `fly secrets set OPEN_SHIP_CONFIG_YAML="$(cat open-ship.yml)"`. The Instance then does not read `OPEN_SHIP_CONFIG`.

A Fly volume can mount with root as its owner. If the log says that `/data` is not writable, set the owner once with `fly ssh console -C "chown -R 1000:1000 /data"`.

## Railway

Railway has no Docker daemon, so the Steward runs its Sandboxes on E2B (see "E2B"). This guide starts from the prebuilt image (see "Prebuilt image") and needs no copy of this repository. When you release the image to your own account with `scripts/release.sh`, use `ghcr.io/<owner>/open-ship:<version>` in step 1. It goes from an empty Railway project to a first Review.

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/open-ship)

The Railway template does steps 1 to 5. It asks for `ANTHROPIC_API_KEY` and `E2B_API_KEY`, and gives the other variables the values in step 3. Before you deploy, set your Repos in `repos` of `OPEN_SHIP_CONFIG_YAML`. Then continue at step 6. The template uses the image `ghcr.io/kstulgys/open-ship:0.1.1`. To deploy a newer version, change the image tag of the service.

1. Create an empty project on Railway. In it, add a service from the Docker image `ghcr.io/kstulgys/open-ship:<version>`.
2. Add a volume to the service, mounted at `/data`.
3. Set these variables on the service:
   - `OPEN_SHIP_CONFIG_YAML`: the Instance config, with no `github` block. The Instance then starts in setup state. Start from this config, and set your Repos in `repos`:

     ```yaml
     data_dir: /data
     server:
       host: 0.0.0.0
       port: 3000
     credentials:
       anthropic:
         type: api_key
         env: ANTHROPIC_API_KEY
     model_roles:
       lens:
         provider: anthropic
         model: claude-haiku-4-5
         credential: anthropic
     repos:
       - acme/app
     # Each connected Repo with no .open-ship/config.yml gets this Repo config.
     repo_defaults:
       review:
         trigger: once
     sandbox:
       backend: e2b
     ```

   - The model API key of each Credential, here `ANTHROPIC_API_KEY`.
   - `E2B_API_KEY`: the E2B API key, for the Steward (see "E2B").
   - `RAILWAY_RUN_UID=0`. Railway mounts a volume with root as the owner, and the `node` user of the image cannot write to it. With this variable, the container runs as root on Railway.
   - `PORT=3000`. Railway sends the health check to the port in `PORT`. Without it, the health check fails and Railway stops the deployment.
4. In the service settings, set the health check path to `/healthz`, and keep one replica (see "Run one replica only").
5. Generate a public domain for the service, with the target port 3000. Deploy the service.
6. Find the setup URL in the deploy log, such as `http://0.0.0.0:3000/setup?token=<token>`. Open it with the public domain in place of `http://0.0.0.0:3000`: `https://<service>.up.railway.app/setup?token=<token>`. Create the GitHub App as in "On the Instance: the setup page". The app keys go to `/data/github-app/` on the volume. The page shows the `github` lines, because the Instance cannot write to `OPEN_SHIP_CONFIG_YAML`.
7. Add the `github` lines to `OPEN_SHIP_CONFIG_YAML`, and deploy again. The Instance starts with the GitHub App. `GET /healthz` now answers `{"status":"ok"}`.
8. Install the app on your Repos from the link on the setup page. Open Ship serves only the Repos that `repos` lists.
9. Open a pull request in one of the Repos. The Review posts the `Open Ship Review` Check and its comments. To use the Steward, turn it on in a Repo (see "Turn on the Steward in a Repo"). Its rounds run on E2B.

Railway docs check, 2026-11-28: a redeploy of a service with a volume stops the old deployment before the new deployment starts. The [volume caveats](https://docs.railway.com/volumes/reference#caveats) say: "To prevent data corruption, we prevent multiple deployments from being active and mounted to the same service. This means that there will be a small amount of downtime when re-deploying a service that has a volume attached, even if there is a healthcheck endpoint configured." So two Instances never write to the volume at the same time. During the downtime, GitHub cannot deliver webhooks. Redeliver a failed delivery from the **Advanced** page of the GitHub App settings. The same page also says that replicas cannot be used with volumes.

A deploy from your own copy of this repository builds the `Dockerfile` and reads `railway.json`. It sets the health check path `/healthz`, one replica, and `requiredMountPath: /data`, so that Railway does not deploy the service with no volume at `/data`. Railway marks this file format (Config as Code) as deprecated: a new service cannot opt in, and Railway reads the file only until 2027-01-01. So also check the health check path and the replica count in the service settings.

To deploy a new version, change the image tag of the service. To go back to a version, set its tag again.

## Kubernetes

Run one Pod with a persistent volume: a StatefulSet with `replicas: 1`. A StatefulSet stops the old Pod before it starts the new one, so two Instances never write to the volume at the same time. Put the Instance config in a ConfigMap and the keys in a Secret. Create the GitHub App as in Fly step 1. Use the prebuilt image `ghcr.io/kstulgys/open-ship:<version>` (see "Prebuilt image"), or an image that you build and push to your own registry.

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: open-ship
spec:
  replicas: 1 # One replica only. See "Run one replica only".
  serviceName: open-ship
  selector:
    matchLabels: { app: open-ship }
  template:
    metadata:
      labels: { app: open-ship }
    spec:
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        fsGroup: 1000
      containers:
        - name: open-ship
          image: ghcr.io/kstulgys/open-ship:<version> # or <registry>/open-ship:<tag> from your own build
          ports: [{ containerPort: 3000 }]
          env:
            - { name: OPEN_SHIP_CONFIG, value: /config/open-ship.yml }
          envFrom:
            - secretRef: { name: open-ship } # ANTHROPIC_API_KEY, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET
          securityContext:
            readOnlyRootFilesystem: true
            allowPrivilegeEscalation: false
          volumeMounts:
            - { name: data, mountPath: /data }
            - { name: config, mountPath: /config, readOnly: true }
      volumes:
        - name: config
          configMap: { name: open-ship } # key: open-ship.yml
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: [ReadWriteOnce]
        resources:
          requests: { storage: 1Gi }
```

Add a Service for port 3000 and an Ingress with TLS at the public URL.

## Back up and restore the data volume

The data volume holds all state of the Instance: the Runs, the GitHub App keys that `setup` wrote, the encrypted Subscription sign-ins, the encrypted Personal sign-ins and, until setup ends, the Setup token. A copy of the volume moves the Instance to a new host. On the new host, the Runs that were in progress when the Instance stopped continue from where they stopped.

Stop the Instance before you copy the volume. A copy of a running SQLite file can be inconsistent. On the new host, mount the copy at any path and set `data_dir` to it. A Run keeps the paths of its files relative to the data folder, so a Review in progress continues.

With a Docker volume (the local CI script `scripts/ci.sh` runs these steps in `test/image/smoke.sh`):

```sh
# Back up
docker stop open-ship
docker run --rm -v open-ship-data:/data:ro -v "$PWD":/backup alpine tar czf /backup/open-ship-data.tgz -C /data .

# Restore on the new host
docker volume create open-ship-data
docker run --rm -v open-ship-data:/data -v "$PWD":/backup:ro alpine tar xzpf /backup/open-ship-data.tgz -C /data
docker run -d --name open-ship -p 3000:3000 --env-file .env -v open-ship-data:/data open-ship
```

With Docker Compose and the `./data` folder:

```sh
# Back up
docker compose stop
sudo tar czf open-ship-data.tgz -C data .
docker compose start

# Restore on the new host, in a clone of this repository
mkdir data && sudo tar xzpf open-ship-data.tgz -C data && sudo chown -R 1000:1000 data
docker compose up -d
```

On Fly, use volume snapshots (`fly volumes snapshots create <volume id>`, then `fly volumes create open_ship_data --snapshot-id <snapshot id>`). On Railway, use the volume backups of the service. On Kubernetes, scale the StatefulSet to 0, then copy the volume or take a VolumeSnapshot.

Start the restored Instance only after the old one has stopped for good, and move the public URL to the new host. Two Instances that run at the same time on copies of the volume both answer each webhook.

## Development

Node 22.19 or later runs the TypeScript source directly.

```sh
npm ci
npm test
npm run typecheck
node src/cli.ts serve --config open-ship.yml
bash test/image/smoke.sh open-ship    # needs Docker, curl and an image built as open-ship
```

CI runs on your machine, not on GitHub Actions. Run it before you push:

```sh
npm run ci                  # npm ci, the railway.json check, typecheck, tests, then the compose.yaml check, the image build and the image smoke test (needs Docker and curl)
SKIP_IMAGE=1 npm run ci     # with no Docker: install, railway.json check, typecheck and tests only
```

With Docker, the tests also run the Steward in the Docker Sandbox. Without Docker, that test is skipped.

### Contract tests against real GitHub

`test/github-contract.test.ts` runs the GitHub Forge against a scratch Repo through a test GitHub App. It checks the Forge operations that the fake Forge cannot prove: `getBranchSha`, `getCommitDiff`, `listFiles`, the counts of changed files and commits from `getPullRequest`, `listOpenPullRequestsWithHead`, the review thread queries (with the `mine` mark on each comment), `replyToReviewComment`, `resolveReviewThread`, `unresolveReviewThread`, a Check that moves from `completed` back to `in_progress`, a status change of a completed Check that keeps its output and external ID, a failed check from another app that has no GitHub Actions job, `listSuiteChecks` with the `check_suite.rerequested` delivery of "Re-run all checks", the `check_run.rerequested` delivery of the re-run button, `rerunJob` (only with `OPEN_SHIP_CONTRACT_ACTIONS_JOB`), the `issue_comment.edited` and `.deleted` deliveries (read back through `GET /app/hook/deliveries`), `listOpenPullRequests`, the `push` delivery with the paths that its commits add, `addLabel` and `removeLabel` with the `pull_request.labeled` delivery of the App's own label change, whose sender is a Bot, and `addReaction` with the `eyes` and `confused` reactions. `npm test` and `npm run ci` skip the file. Run it on your machine only, never in GitHub Actions:

```sh
OPEN_SHIP_CONTRACT_PRIVATE_KEY="<your value>" \
  OPEN_SHIP_GITHUB_CONTRACT=1 npx vitest run test/github-contract.test.ts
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

### Contract tests against real E2B

`test/e2b-contract.test.ts` runs the `e2b` backend against real E2B. A Steward round on `e2b` clones the pull request, runs a command, commits, and the Instance pushes the commit to the fake Forge. A second round on an environment with `network: off` shows that a network call fails, that the setup script and the variables of the environment work, and that the E2B key variable is not in the Sandbox environment. It also runs the backend check with the key and with a wrong key. `npm test` and `npm run ci` skip the file. Run it on your machine only, never in GitHub Actions:

```sh
E2B_API_KEY="<your value>" \
  OPEN_SHIP_E2B_CONTRACT=1 npx vitest run test/e2b-contract.test.ts
```

Without `E2B_API_KEY`, only the wrong-key check runs. Each test removes the E2B Sandboxes that it starts.

## License

MIT
