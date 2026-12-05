# 10: A first Review from your Linux laptop

This tutorial takes you from a Linux laptop to a Review on a pull request in `acme/app`. You deploy the Instance stack on Docker on the laptop, with `bun alchemy deploy` from a clone of this repository. Tailscale Funnel gives the Instance a public HTTPS URL. The laptop keeps its sleep settings, so the Instance works only while the laptop is awake. This fits one person or a small team that tries Open Ship. [On a laptop](../hosting/docker.md#on-a-laptop) says what sleep and a taken port change.

## Before you start

- A Linux laptop with Docker Engine, and a user in the group `docker`. Add it with `sudo usermod -aG docker "$USER"`, then sign out and sign in again.
- A [Tailscale](https://tailscale.com) account, and Tailscale on the laptop, signed in to it.
- Bun 1.4.5 or later and git.
- An Anthropic API key. It pays for the model calls of the Instance (see [Credentials and Spend](../credentials.md) for other providers).
- Owner access to the organization `acme` on GitHub, so that you can create a GitHub App in it. The dashboard and Personal sign-ins in [tutorial 06](06-spend-and-payers.md) need the app in the organization.
- The Repo `acme/app`, with write access.

This tutorial sets up no Sandbox. The Steward is off in the Default Repo config, so no Steward round runs before you turn it on.

[Docker on one machine](../hosting/docker.md) gives the details of each step.

## Steps

1. Start Docker, and check that your user runs it with no `sudo`:

   ```sh
   sudo systemctl enable --now docker
   docker info --format '{{.ServerVersion}}'
   ```

   **Done when:** `docker info` prints a version. Do not change the sleep settings of the laptop.

2. Put Docker in swarm mode. The Instance stack runs its parts as swarm services:

   ```sh
   docker swarm init --advertise-addr 127.0.0.1
   ```

   **Done when:** `docker info --format '{{.Swarm.LocalNodeState}}'` prints `active`.

3. Clone this repository at the release tag, and install its dependencies. Run each later command of this tutorial in the clone:

   ```sh
   git clone https://github.com/kstulgys/open-ship.git
   cd open-ship
   git checkout v0.4.1
   bun install
   ```

   **Done when:** `bun install` ends with no error, and `git describe --tags` prints `v0.4.1`.

4. Write `.env` in the clone, with the host, a new passphrase for the state of the stack, and the Anthropic API key. Keep a copy of the passphrase in a secret manager:

   ```sh
   echo "OPEN_SHIP_HOST=docker" >> .env
   echo "ALCHEMY_STATE_PASSPHRASE=$(openssl rand -base64 32)" >> .env
   echo "ANTHROPIC_API_KEY=<key>" >> .env
   ```

   **Done when:** `.env` has the three lines.

5. Write `open-ship.yml` in the clone. It has no `sandbox` block. `repo_defaults` gives each Repo with no `.open-ship/config.yml` a Review when a pull request opens (see [Default Repo config](../review.md#default-repo-config)):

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

   **Done when:** `git status` does not list `open-ship.yml` and `.env`, because git ignores them.

6. Give the Instance a public URL. Tailscale Funnel forwards `https://<machine>.<tailnet>.ts.net` to port 3000 of the laptop. The URL stays the same on each network and after a reboot, so the webhook URL of the GitHub App does not change:

   ```sh
   sudo tailscale funnel --bg 3000
   ```

   When a dev server uses port 3000, see [On a laptop](../hosting/docker.md#on-a-laptop).

   **Done when:** `tailscale funnel status` names `https://<machine>.<tailnet>.ts.net`.

7. Create the GitHub App with `setup`. Give it the public URL and the organization `acme`:

   ```sh
   bun src/cli.ts setup --url https://<machine>.<tailnet>.ts.net --org acme
   ```

   Open the local page that `setup` prints, `http://localhost:3000`. Select **Continue to GitHub**. GitHub can first ask you to confirm access with the page **Confirm access**. GitHub then shows the app settings with the name `open-ship-acme`. When GitHub says that the name is taken, change it. Select **Create GitHub App for acme**. GitHub sends you back to the local page.

   **Done when:** `setup` prints the link that installs the app. In the clone, `data/github-app/` has `private-key.pem`, `webhook-secret` and `client-secret`, and `open-ship.yml` has a `github` block with `app_id`.

8. Give the keys of the app to the deploy. Add the keys to `.env`:

   ```sh
   printf 'GITHUB_APP_PRIVATE_KEY="%s"\n' "$(cat data/github-app/private-key.pem)" >> .env
   printf 'GITHUB_WEBHOOK_SECRET=%s\n' "$(cat data/github-app/webhook-secret)" >> .env
   printf 'GITHUB_CLIENT_SECRET=%s\n' "$(cat data/github-app/client-secret)" >> .env
   ```

   In `open-ship.yml`, keep `app_id` as `setup` wrote it, and replace the lines `private_key_file` and `webhook_secret_file` with the variables. The nodes read the keys only from the variables (see [The GitHub App on an Instance stack](../hosting.md#the-github-app-on-an-instance-stack)):

   ```yaml
   # open-ship.yml (part): keep app_id, replace the two *_file lines
   github:
     app_id: 123456
     private_key_env: GITHUB_APP_PRIVATE_KEY
     webhook_secret_env: GITHUB_WEBHOOK_SECRET
   ```

   Then check the config:

   ```sh
   bun src/cli.ts check-config --skip-sandbox
   ```

   **Done when:** `check-config` prints `Instance config open-ship.yml is valid.` and `Credential anthropic (api_key) on anthropic/claude-haiku-4-5: working`.

9. Deploy the Instance stack. The deploy prints the plan and asks you to approve it. The first deploy builds two images on the computer and starts three Docker services: the Rivet engine, one node and the server. It takes some minutes:

   ```sh
   bun alchemy deploy --stage prod
   ```

   **Done when:** the deploy ends with `Done:`, and `curl https://<machine>.<tailnet>.ts.net/healthz` answers `{"status":"ok"}`. The node connects some seconds after the deploy ends: until then, the answer is `{"status":"failing"}`.

10. Open the link that `setup` printed, and install the app on the organization `acme`. Select the Repo `acme/app`. Open Ship serves only the Repos that `repos` lists.

   **Done when:** the settings of `acme/app` on GitHub list the app under **GitHub Apps**.

11. In `acme/app`, push a branch with a small code change, and open a pull request that is not a draft.

   **Done when:** the pull request has the `Open Ship Review` Check. Its title goes from `Review queued` to `Review in progress`, and then to the result: `No findings`, or the count of Findings, such as `2 findings: 1 Important, 1 Nit`. Each Finding on a line of the diff is a review comment on that line.

## What you have now

An Instance stack runs on the laptop while it is awake, with the server at `https://<machine>.<tailnet>.ts.net`. While the laptop sleeps, GitHub cannot deliver webhooks. [On a laptop](../hosting/docker.md#on-a-laptop) says how to get a missed Review back.

Tutorials 02 to 07 continue on the Fly Instance of tutorial 01. Follow them on the laptop as [the list of tutorial 08](08-home-server.md#tutorials-02-to-07-on-a-home-server) tells.

## Next

- [On a laptop](../hosting/docker.md#on-a-laptop): sleep, a taken port, and how to stop the Instance.
- [02: A Review tuned for your team](02-tune-review.md): the next tutorial.
