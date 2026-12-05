# 09: A first Review on a Hetzner server

This tutorial takes you from an empty Hetzner Cloud project to a Review on a pull request in `acme/app`. You deploy the Instance stack to Hetzner with `bun alchemy deploy` from a clone of this repository. The stack makes one server with one volume, and runs the Instance on it. Caddy on the server gets an HTTPS certificate, so you need no domain. You create the GitHub App in the organization `acme` with `setup` on your computer. Then you install the app on `acme/app`, and open a pull request.

## Before you start

- A Hetzner Cloud project, and an API token of the project with read and write access. Make the token in the Hetzner Console, under **Security** > **API tokens**.
- Bun 1.4.5 or later and git on your computer. Your computer needs no Docker.
- An Anthropic API key. It pays for the model calls of the Instance (see [Credentials and Spend](../credentials.md) for other providers).
- Owner access to the organization `acme` on GitHub, so that you can create a GitHub App in it. The dashboard and Personal sign-ins in [tutorial 06](06-spend-and-payers.md) need the app in the organization.
- The Repo `acme/app`, with write access.

This tutorial sets up no Sandbox. The Steward is off in the Default Repo config, so no Steward round runs before you turn it on.

[Hetzner](../hosting/hetzner.md) gives the details of each step, and tells how to use a domain of your own. To run the Instance on a VPS that you already have, follow [tutorial 08](08-home-server.md) on it. Then put HTTPS in front of it, as [A public URL](../hosting/docker.md#a-public-url) tells.

## Steps

1. Clone this repository at the release tag, and install its dependencies. Run each command of this tutorial in the clone:

   ```sh
   git clone https://github.com/kstulgys/open-ship.git
   cd open-ship
   git checkout v0.5.0
   bun install
   ```

   **Done when:** `bun install` ends with no error, and `git describe --tags` prints `v0.5.0`.

2. Write `.env` in the clone. It holds the host, the Hetzner token, a new passphrase for the stack state, and the Anthropic API key. Keep a copy of the passphrase in a secret manager:

   ```sh
   echo "OPEN_SHIP_HOST=hetzner" >> .env
   echo "HCLOUD_TOKEN=<token>" >> .env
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

4. Deploy the Instance stack once, to get the URL of the Instance. The deploy prints the plan and asks you to approve it. It makes the server and waits until the Instance answers, which takes some minutes:

   ```sh
   bun alchemy deploy --stage prod
   ```

   The deploy ends with the outputs of the stack. `url` is the URL of the Instance: the address of the server with dashes, under `sslip.io`. This tutorial writes that domain as `<address>.sslip.io`.

   **Done when:** the deploy ends with `Done:`, and `curl https://<address>.sslip.io/healthz` answers `{"status":"setup"}`. The Instance waits for a GitHub App. Caddy can need a minute for the first certificate, so try again when `curl` gives a TLS error.

5. Create the GitHub App with `setup` on your computer. Give it the URL of the Instance, and the organization `acme`:

   ```sh
   bun src/cli.ts setup --url https://<address>.sslip.io --org acme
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

   **Done when:** `check-config` prints `Credential anthropic (api_key) on anthropic/claude-haiku-4-5: working`, the deploy ends with `Done:`, and `curl https://<address>.sslip.io/healthz` answers `{"status":"ok"}`.

7. Open the link that `setup` printed, and install the app on the organization `acme`. Select **Only select repositories**, then the Repo `acme/app`, and select **Install**. Open Ship serves only the Repos that `repos` lists.

   **Done when:** the settings of `acme/app` on GitHub list the app under **GitHub Apps**.

8. In `acme/app`, push a branch with a small code change, and open a pull request that is not a draft.

   **Done when:** the pull request has the `Open Ship Review` Check. Its title goes from `Review queued` to `Review in progress`, and then to the result. The result is `No findings`, or the count of Findings, such as `2 findings: 1 Important, 1 Nit`. Each Finding on a line of the diff is a review comment on that line.

## What you have now

An Instance stack runs on Hetzner, with the Instance at `https://<address>.sslip.io` and the GitHub App `open-ship-acme` in the organization `acme`. Each new pull request in `acme/app` gets one Review. The Review posts the `Open Ship Review` Check and its Findings. Keep the folder `.alchemy/` of the clone and the passphrase: each later deploy needs them. Do not share or commit `.alchemy/`: its logs can hold secrets.

Tutorials 02 to 07 continue on the Fly Instance of tutorial 01. Follow them on Hetzner as [the list of tutorial 08](08-home-server.md#tutorials-02-to-07-on-a-home-server) tells. Use `https://<address>.sslip.io` in place of the Funnel URL. In tutorial 03, use the `sprites` backend, as that tutorial does. The `docker` backend does not run on the Hetzner host (see [The Steward on Hetzner](../hosting/hetzner.md#the-steward-on-hetzner)).

## Next

- [Hetzner](../hosting/hetzner.md): a domain of your own, the log of the Instance, and how to remove the stack.
- [Back up and restore the data folder](../hosting/backup.md#on-hetzner): copy the volume of the Instance.
- [02: A Review tuned for your team](02-tune-review.md): the next tutorial.
