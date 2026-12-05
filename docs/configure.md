# Configure an Instance

## Create the GitHub App

There are two ways to create the GitHub App. Both send the same manifest to GitHub, so the app gets the same permissions and events:

- The setup page of the Instance. It keeps the app in the Instance aggregate, where the server and every node of an Instance stack read it.
- The `setup` command on your computer. It writes the keys to files, which you then give to the deploy (see [The GitHub App on an Instance stack](hosting.md#the-github-app-on-an-instance-stack)).

A Control plane that runs Instances for many teams can hold the GitHub App in place of the Instance. The Instance then gets its installation tokens from a token broker and holds no App private key. See [GitHub tokens from a token broker](hosting/token-broker.md).

### On the Instance: the setup page

The Instance starts in setup state when two conditions are true. First, the Instance config does not exist, or sets no `github.app_id`. Second, neither the Instance aggregate nor the data folder has a GitHub App from an earlier setup. In setup state, the Instance answers only `/setup` and `/healthz` (200 with `{"status":"setup"}`). It answers each other path, webhooks too, with 503.

1. Deploy the Instance with no `github` block in the Instance config, or with only `github.base_url` for GitHub Enterprise Server. Set `OPEN_SHIP_SIGN_IN_KEY` (or the variable that `sign_in_key_env` names) to a long random secret, such as the output of `openssl rand -base64 32`. The setup page seals the keys of the app with it. Without the key, the setup page answers 503 and says to set it.
2. At start, the Instance makes a Setup token: 32 random bytes in `<data_dir>/setup-token`, mode 0600. It writes the setup URL with the token to the log, such as `http://0.0.0.0:3000/setup?token=<token>`. When `dashboard.public_url` is set, the log uses it. Otherwise, put the public URL of the Instance in place of the host and port. The token stays the same after a restart, until setup ends.
3. Open the setup URL. Without the token, or with a wrong one, the page answers 403. The page takes the public URL from the address in your browser. To change it, or to create the app in an organization, use **Change the settings**.
4. Select **Continue to GitHub**, check the app name, and select **Create GitHub App**. GitHub sends you back to `<public URL>/setup/callback`. The Instance refuses a callback with a state value that does not come from the Setup token, and then writes nothing.
5. The Instance seals three keys of the app with the sign-in key: the private key, the webhook secret and the OAuth client secret. It keeps them in the Instance aggregate with the app ID, the slug and the client ID. It writes no key file and does not change the Instance config. Then it deletes the Setup token file.
6. Install the app on your Repos from the link on the page. The Instance runs with the app in a few seconds, on every node, with no restart.

When the Instance config sets no `github.app_id`, the Instance looks in `<data_dir>/github-app/`. When `app.json` and the two key files are there, the Instance uses that GitHub App: `app_id` from `app.json`, and `private_key_file` and `webhook_secret_file` from that folder. With no app there, the Instance uses the app of the setup page from the Instance aggregate. A `github` key that the config sets, such as `base_url`, stays. With a `dashboard` block that does not set the client ID and the client secret, they also come from that folder or from the Instance aggregate. `check-config` reads the config in the same way, and prints `GitHub App <id> from <data_dir>/github-app, where setup wrote it` or `GitHub App <id> from the Instance aggregate, where setup wrote it`. On an Instance stack, `check-config` reads the Instance aggregate only with the `RIVET_*` variables (see [Reach the Instance stack from your computer](hosting.md#reach-the-instance-stack-from-your-computer)).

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
bun src/cli.ts check-config --config open-ship.yml
```

`check-config` validates the Instance config, including `repo_defaults` (see [Default Repo config](review.md#default-repo-config)) and `default_policy` (see [A Default Policy for each Repo](approvals.md#a-default-policy-for-each-repo)), and makes one small test call for each Credential that a Model role names. It prints each Credential as `working` or `failing`, with the provider error, or as `unused` when no Model role names it. It exits with code 1 when one fails. With Personal sign-ins on and the fallback `none` or `payer`, a Credential pays for nothing. So `check-config` makes no test call on it and prints it as `not tested`. Such a Credential does not cause exit code 1. With `github.token_broker`, it asks the token broker for the App slug, and prints `working`, or `failing` with the error, which gives exit code 1 (see [Check the broker](hosting/token-broker.md#check-the-broker)). Then it prints the Model role that each Agent uses. Only the `lens` role is required. A role that is not mapped uses the model of another role: `verifier` and `steward` use `lens`, and `deep_verifier` uses `verifier`. For example, `Steward uses Model role lens (no steward role)`. Then it prints whether the Instance config sets a Default Policy, and its mode, for example `Default Policy (default_policy): set, mode observe. Each Repo with no .open-ship/approvals.yml and no .open-ship/approvals.yaml gets it.` Then it prints each Sandbox environment, and whether Repo configs can define one (`steward.sandbox`), with the names of the Sandbox secrets and never their values. The line `Repo config key steward.sandbox_size: …` says whether the Sandbox backend reads the Sandbox size of a Repo config: only the `remote` backend sends it to the Sandbox service. Then it prints the Personal sign-in settings (see [Personal sign-ins](credentials/personal-sign-ins.md)): `off`, or the fallback (with the Fallback Payer for `payer`) and, for each Model role, the model for each provider in its `personal` map. It makes no test call on a Personal sign-in. Last, it checks the Sandbox backend: it starts one Sandbox of the default Sandbox environment, runs `git --version` in it and removes it. When that environment has `network: off`, every backend except `local` also reads the network back from the Sandbox (see [Network off](steward/sandbox.md#network-off)). It prints `working` with the git version, or `failing` with the error, and a failure gives exit code 1. `--skip-sandbox` leaves this step out, for example on a computer that cannot reach the Docker daemon. On the `local` backend, it then prints the warnings that `serve` logs at each start. On an Instance stack, run it in the clone with `bun src/cli.ts check-config`: Bun reads `.env` of the clone, so it gets the same secrets as the deploy.

When `OPEN_SHIP_CONFIG_YAML` is set, `check-config` checks the Instance config in that variable, and the first line says so: `Instance config from the environment variable OPEN_SHIP_CONFIG_YAML is valid. The config file is not read.` To check a running Instance, call `GET /healthz` on its public URL (see [Health check](hosting.md#health-check)).

## Turn an Agent off

You can stop one Agent on the whole Instance, for example in an incident. Set it to `off` in the Instance config and deploy (see [Change the Instance config](hosting.md#change-the-instance-config)):

```yaml
agents:
  review: on
  steward: off
  approvals: on
tips: on
```

Each Agent is `on` by default. An Agent that is off starts no Runs. A Command for it (`@open-ship review`, `@open-ship steward` or the `open-ship-steward` label, `@open-ship stop` and its aliases, a Steward instruction, `@open-ship approve`, `@open-ship approvals ...`), and the re-run button of the Review Check or the Approvals Check, get one comment per pull request that says the Operator turned it off. With `approvals: off`, Open Ship posts no Approvals Check and no Merge queue stamp, and never approves; an Approvals Run that waits for `max_age` ends when it wakes, and a closed pull request starts no evaluation. With `review: off`, a Policy that reads `open-ship/code_review` gets no Review, so that Classifier has no result. A Steward session that runs when you turn the Steward off is not stopped: comment `@open-ship stop` on its pull request. That Command still ends the session, and the one comment says so.

`tips: off` stops the tip comments on draft and fork pull requests. Answers to a person, such as the comment for an Agent that is off, are not tips and still post.