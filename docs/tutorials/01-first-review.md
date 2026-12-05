# 01: A first Review on a pull request

This tutorial takes you from an empty Fly account to a Review on a pull request in `acme/app`. You deploy the Instance stack to Fly with `bun alchemy deploy` from a clone of this repository. Fly runs the Instance on one Machine with one volume. So you need no server and no Docker on your computer. You create the GitHub App in the organization `acme` with `setup` on your computer. Then you install the app on `acme/app`, and open a pull request. The later tutorials continue on this Instance.

## Before you start

- A Fly account with a card on file, and a Fly organization token. Make the token in the Fly dashboard under **Tokens**, or with `fly tokens create org`.
- Bun 1.4.5 or later and git on your computer.
- An Anthropic API key. It pays for the model calls of the Instance (see [Credentials and Spend](../credentials.md) for other providers).
- Owner access to the organization `acme` on GitHub, so that you can create a GitHub App in it. The dashboard and Personal sign-ins in [tutorial 06](06-spend-and-payers.md) need the app in the organization.
- The Repo `acme/app`, with write access.

This tutorial sets up no Sandbox. The Steward is off in the Default Repo config, so no Steward round runs before [tutorial 03](03-steward.md) turns it on.

[Fly](../hosting/fly.md) gives the details of each step. To run the Instance on a computer of your own, such as a Mac mini, follow [tutorial 08](08-home-server.md). To run it on a Hetzner Cloud server, follow [tutorial 09](09-vps.md) (see also [Hetzner](../hosting/hetzner.md)). To try it on a Linux laptop, follow [tutorial 10](10-laptop.md).

## Steps

1. Clone this repository at the release tag, and install its dependencies. Run each command of this tutorial in the clone:

   ```sh
   git clone https://github.com/kstulgys/open-ship.git
   cd open-ship
   git checkout v0.5.0
   bun install
   ```

   **Done when:** `bun install` ends with no error, and `git describe --tags` prints `v0.5.0`.

2. Write `.env` in the clone. It holds the host, the Fly token, a new passphrase for the stack state, and the Anthropic API key. Keep a copy of the passphrase in a secret manager:

   ```sh
   echo "OPEN_SHIP_HOST=fly" >> .env
   echo "FLY_API_TOKEN=<token>" >> .env
   echo "ALCHEMY_STATE_PASSPHRASE=$(openssl rand -base64 32)" >> .env
   echo "ANTHROPIC_API_KEY=<key>" >> .env
   ```

   **Done when:** `.env` has the four lines. `git status` does not list `.env`, because git ignores it.

3. Write `open-ship.yml` in the clone. It has no `github` block, so the Instance waits for a GitHub App. It has no `sandbox` block. `repo_defaults` gives each Repo with no `.open-ship/config.yml` a Review when a pull request opens (see [Default Repo config](../review.md#default-repo-config)):

   ```yaml
   # open-ship.yml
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
   repo_defaults:
     review:
       trigger: once
   ```

   **Done when:** `git status` does not list `open-ship.yml`, because git ignores it.

4. Deploy the Instance stack once, to get the URL of the Instance. The deploy prints the plan and asks you to approve it:

   ```sh
   bun alchemy deploy --stage prod
   ```

   The deploy ends with the outputs of the stack. `url` is the URL of the Instance, such as `https://<app>.fly.dev`. This tutorial writes that domain as `<app>.fly.dev`.

   **Done when:** the deploy ends with `Done:`, and `curl https://<app>.fly.dev/healthz` answers `{"status":"setup"}`. The Instance waits for a GitHub App.

5. Create the GitHub App with `setup` on your computer. Give it the URL of the Instance, and the organization `acme`:

   ```sh
   bun src/cli.ts setup --url https://<app>.fly.dev --org acme
   ```

   Open the local page that `setup` prints, `http://localhost:3000`. The page sends you on to GitHub. When it stays open, select **Continue to GitHub**. GitHub can first ask you to confirm access with the page **Confirm access**. GitHub then shows the app settings with the name `open-ship-acme`. When GitHub says that the name is taken, change it. Select **Create GitHub App for acme**. GitHub sends you back to the local page.

   **Done when:** `setup` prints the link that installs the app. In the clone, `data/github-app/` has `private-key.pem`, `webhook-secret` and `client-secret`, and `open-ship.yml` has a `github` block with `app_id`.

6. Give the keys of the app to the deploy, and deploy again. Add the keys to `.env`:

   ```sh
   printf 'GITHUB_APP_PRIVATE_KEY="%s"\n' "$(cat data/github-app/private-key.pem)" >> .env
   printf 'GITHUB_WEBHOOK_SECRET=%s\n' "$(cat data/github-app/webhook-secret)" >> .env
   printf 'GITHUB_CLIENT_SECRET=%s\n' "$(cat data/github-app/client-secret)" >> .env
   ```

   In `open-ship.yml`, keep `app_id` as `setup` wrote it, and replace the lines `private_key_file` and `webhook_secret_file` with the variables. The container of the Instance does not have the key files of your computer. So it reads the keys from the variables (see [The GitHub App on an Instance stack](../hosting.md#the-github-app-on-an-instance-stack)):

   ```yaml
   # open-ship.yml (part): keep app_id, replace the two *_file lines
   github:
     app_id: 123456
     private_key_env: GITHUB_APP_PRIVATE_KEY
     webhook_secret_env: GITHUB_WEBHOOK_SECRET
   ```

   Check the config, then deploy:

   ```sh
   bun src/cli.ts check-config --skip-sandbox
   bun alchemy deploy --stage prod
   ```

   **Done when:** `check-config` prints `Credential anthropic (api_key) on anthropic/claude-haiku-4-5: working`, the deploy ends with `Done:`, and `curl https://<app>.fly.dev/healthz` answers `{"status":"ok"}`.

7. Open the link that `setup` printed, and install the app on the organization `acme`. Select **Only select repositories**, then the Repo `acme/app`, and select **Install**. Open Ship serves only the Repos that `repos` lists.

   **Done when:** the settings of `acme/app` on GitHub list the app under **GitHub Apps**.

8. In `acme/app`, push a branch with a small code change, and open a pull request that is not a draft.

   **Done when:** the pull request has the `Open Ship Review` Check. Its title goes from `Review queued` to `Review in progress`, and then to the result. The result is `No findings`, or the count of Findings, such as `2 findings: 1 Important, 1 Nit`. Each Finding on a line of the diff is a review comment on that line.

## What you have now

An Instance stack runs on Fly, with the Instance at `https://<app>.fly.dev` and the GitHub App `open-ship-acme` in the organization `acme`. Each new pull request in `acme/app` gets one Review. The Review posts the `Open Ship Review` Check and its Findings. The Instance config is `open-ship.yml` in the clone, and the secrets are in `.env`. The later tutorials change them as [Change the Instance config](../hosting.md#change-the-instance-config) tells. Edit `open-ship.yml` or `.env`, run `bun src/cli.ts check-config --skip-sandbox`, then run `bun alchemy deploy --stage prod`. Keep the folder `.alchemy/` of the clone and the passphrase. Each later deploy needs them (see [Back up and restore the data folder](../hosting/backup.md)).

## Next

- [Fly](../hosting/fly.md): the Steward on Fly, and how to remove the stack.
- Other hosts: [Docker on one machine](../hosting/docker.md), [Hetzner](../hosting/hetzner.md), [VPS with Docker Compose](../hosting/compose.md) and [Kubernetes](../hosting/kubernetes.md).
- [Configure an Instance](../configure.md): `setup`, `check-config`, and how to turn an Agent off.
- [Review](../review.md): when a Review starts, the Review Commands, and Review instructions.
- [Steward](../steward.md): turn on the Steward in a Repo. On Fly, its Sandboxes run off the Machine (see [The Steward on Fly](../hosting/fly.md#the-steward-on-fly)).
- [02: A Review tuned for your team](02-tune-review.md): the next tutorial.