# 08: A first Review from a home server

This tutorial takes you from an empty Mac mini to a Review on a pull request in `acme/app`. [Tutorial 01](01-first-review.md) does the same on Fly. You deploy the Instance stack on Docker on the computer itself, with `bun alchemy deploy` from a clone of this repository. Tailscale Funnel gives the Instance a public HTTPS URL, so you need no domain and no change on your router. You create the GitHub App in the organization `acme` with `setup`. Then you install the app on `acme/app`, and open a pull request. A Linux computer with Docker Engine follows the same steps. Each step gives the Linux form where it differs. On a Linux laptop, follow [tutorial 10](10-laptop.md). Tutorial 10 keeps the sleep settings of the laptop.

## Before you start

- A Mac mini with Apple Silicon that can stay on, with an administrator account. Or a Linux computer with Docker Engine.
- On macOS, [Docker Desktop](https://www.docker.com/products/docker-desktop/). The maintainers have not tested OrbStack, which also has a swarm mode.
- A [Tailscale](https://tailscale.com) account, and Tailscale on the computer, signed in to it.
- Bun 1.4.5 or later and git.
- An Anthropic API key. It pays for the model calls of the Instance (see [Credentials and Spend](../credentials.md) for other providers).
- Owner access to the organization `acme` on GitHub, so that you can create a GitHub App in it. The dashboard and Personal sign-ins in [tutorial 06](06-spend-and-payers.md) need the app in the organization.
- The Repo `acme/app`, with write access.

This tutorial sets up no Sandbox. The Steward is off in the Default Repo config, so no Steward round runs before you turn it on.

[Docker on one machine](../hosting/docker.md) gives the details of each step.

## Steps

1. Keep the computer on. An Instance that sleeps gets no webhooks. On macOS, turn off sleep and turn on start after a power failure:

   ```sh
   sudo pmset -a sleep 0
   sudo pmset -a autorestart 1
   ```

   In the settings of Docker Desktop, turn on the start at login. Docker Desktop starts only after a person signs in on the Mac. To start it with no person at the Mac, set **Automatically log in as** in **System Settings** > **Users & Groups**. macOS gives it only when FileVault is off. On Linux, turn on the Docker service and turn off sleep. Then set the firmware to power on after a power failure:

   ```sh
   sudo systemctl enable --now docker
   sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
   ```

   **Done when:** `pmset -g` shows `sleep` with `0` and `autorestart` with `1`. On Linux, `systemctl is-enabled docker` prints `enabled`, and `systemctl is-enabled sleep.target` prints `masked`.

2. Put Docker in swarm mode. The Instance stack runs its parts as swarm services:

   ```sh
   docker swarm init --advertise-addr 127.0.0.1
   ```

   **Done when:** `docker info --format '{{.Swarm.LocalNodeState}}'` prints `active`.

3. Clone this repository at the release tag, and install its dependencies. Run each later command of this tutorial in the clone:

   ```sh
   git clone https://github.com/kstulgys/open-ship.git
   cd open-ship
   git checkout v0.4.0
   bun install
   ```

   **Done when:** `bun install` ends with no error, and `git describe --tags` prints `v0.4.0`.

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

6. Give the Instance a public URL. Tailscale Funnel forwards `https://<machine>.<tailnet>.ts.net` to port 3000 of the computer, where the server of the stack listens. `--bg` keeps the setting after a reboot. `<machine>` is the name of the computer in Tailscale, and `<tailnet>` is the name of your tailnet. On Linux, run the command with `sudo`:

   ```sh
   tailscale funnel --bg 3000
   ```

   When Funnel is off for your tailnet, the command prints a link to turn it on, and waits. Open the link, and select **Enable Funnel**. The command then continues. Before you continue, read [What the machine exposes](../hosting/docker.md#what-the-machine-exposes).

   **Done when:** `tailscale funnel status` names `https://<machine>.<tailnet>.ts.net`.

7. Create the GitHub App with `setup`. Give it the public URL and the organization `acme`:

   ```sh
   bun src/cli.ts setup --url https://<machine>.<tailnet>.ts.net --org acme
   ```

   Open the local page that `setup` prints, `http://localhost:3000`. Select **Continue to GitHub**. GitHub can first ask you to confirm access with the page **Confirm access**. GitHub then shows the app settings with the name `open-ship-acme`. When GitHub says that the name is taken, change it. Select **Create GitHub App for acme**. GitHub sends you back to the local page.

   **Done when:** `setup` prints the link that installs the app, `data/github-app/` in the clone has `private-key.pem`, `webhook-secret` and `client-secret`, and `open-ship.yml` has a `github` block with `app_id`.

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

9. Deploy the Instance stack. The deploy prints the plan and asks you to approve it. The first deploy builds two images on the computer and starts three Docker services: the control plane, one node and the server. It takes some minutes:

   ```sh
   bun alchemy deploy --stage prod
   ```

   **Done when:** the deploy ends with `Done:`, and `curl https://<machine>.<tailnet>.ts.net/healthz` answers `{"status":"ok"}`. The node connects some seconds after the deploy ends: until then, the answer is `{"status":"failing"}`.

10. Open the link that `setup` printed, and install the app on the organization `acme`. Select the Repo `acme/app`. Open Ship serves only the Repos that `repos` lists.

   **Done when:** the settings of `acme/app` on GitHub list the app under **GitHub Apps**.

11. In `acme/app`, push a branch with a small code change, and open a pull request that is not a draft.

   **Done when:** the pull request has the `Open Ship Review` Check. Its title goes from `Review queued` to `Review in progress`, and then to the result: `No findings`, or the count of Findings, such as `2 findings: 1 Important, 1 Nit`. Each Finding on a line of the diff is a review comment on that line.

## What you have now

An Instance stack runs on your computer, with the server at `https://<machine>.<tailnet>.ts.net` and the GitHub App `open-ship-acme` in the organization `acme`. Docker starts its services again after a reboot or a power failure. Each new pull request in `acme/app` gets one Review. The Review posts the `Open Ship Review` Check and its Findings. The Instance config is `open-ship.yml` in the clone, the secrets are in `.env`, and the state of the control plane is in a Docker volume. Keep the folder `.alchemy/` of the clone and the passphrase: each later deploy needs them.

## Tutorials 02 to 07 on a home server

Tutorials 02 to 07 continue on the Fly Instance of tutorial 01. Their steps work the same on a home server: a change of the Instance config is an edit of `open-ship.yml` or `.env`, a `check-config`, and `bun alchemy deploy --stage prod` in the clone (see [Change the Instance config](../hosting.md#change-the-instance-config)). Use the Funnel URL in place of `https://<app>.fly.dev`. In tutorial 03, the Steward runs its Sandboxes on Fly Sprites: a Sprites token works from any host. On a home server, the `docker` Sandbox backend also works: the node starts the Sandbox containers on the Docker of the computer (see [The Steward on Docker](../hosting/docker.md#the-steward-on-docker)).

## Next

- [Docker on one machine](../hosting/docker.md): the logs, what the machine exposes, and how to remove the stack.
- [Back up and restore an Instance stack](../hosting/backup.md#on-docker): copy the volume of the control plane.
- [Configure an Instance](../configure.md): `setup`, `check-config`, and how to turn an Agent off.
- [Review](../review.md): when a Review starts, the Review Commands, and Review instructions.
- [02: A Review tuned for your team](02-tune-review.md): the next tutorial.
