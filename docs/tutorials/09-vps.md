# 09: A first Review on a VPS

This tutorial takes you from an empty Ubuntu VPS to a Review on a pull request in `acme/app`. You deploy the Instance stack on Docker on the VPS, with `bun alchemy deploy` from a clone of this repository. Caddy gets an HTTPS certificate for your domain and forwards it to the Instance. You create the GitHub App in the organization `acme` with `setup`. Then you install the app on `acme/app`, and open a pull request.

## Before you start

- A VPS with Ubuntu 24.04, 2 vCPU and 4 GB of memory or more, and a user with `sudo`, such as a Hetzner Cloud server. To let the Instance stack make the server for you, see [Hetzner](../hosting/hetzner.md).
- A domain, such as `open-ship.example.com`, with an A record that points at the address of the VPS. A VPS with no domain can use Tailscale Funnel in place of Caddy, as step 5 of [tutorial 08](08-home-server.md) tells.
- The firewall of your VPS provider, set to let in only ports 22, 80 and 443. Docker publishes port 3000 on each interface, and `ufw` does not filter it (see [What the machine exposes](../hosting/docker.md#what-the-machine-exposes)).
- Bun 1.4.5 or later and git.
- An Anthropic API key. It pays for the model calls of the Instance (see [Credentials and Spend](../credentials.md) for other providers).
- Owner access to the organization `acme` on GitHub, so that you can create a GitHub App in it. The dashboard and Personal sign-ins in [tutorial 06](06-spend-and-payers.md) need the app in the organization.
- The Repo `acme/app`, with write access.

This tutorial sets up no Sandbox. The Steward is off in the Default Repo config, so no Steward round runs before you turn it on.

[Docker on one machine](../hosting/docker.md) gives the details of each step. Run each command on the VPS, over SSH.

## Steps

1. Install Docker Engine and Bun, and add your user to the group `docker`. Then sign out and sign in again, so that the group applies:

   ```sh
   curl -fsSL https://get.docker.com | sudo sh
   sudo usermod -aG docker "$USER"
   sudo apt-get install -y git unzip
   curl -fsSL https://bun.sh/install | bash
   ```

   **Done when:** `docker info --format '{{.ServerVersion}}'` prints a version with no `sudo`, and `bun --version` prints 1.4.5 or later.

2. Clone this repository at the release tag, and install its dependencies. Run each later command of this tutorial in the clone:

   ```sh
   git clone https://github.com/kstulgys/open-ship.git
   cd open-ship
   git checkout v0.5.0
   bun install
   ```

   **Done when:** `bun install` ends with no error, and `git describe --tags` prints `v0.5.0`.

3. Write `.env` in the clone, with the host, a new passphrase for the state of the stack, and the Anthropic API key. Keep a copy of the passphrase in a secret manager:

   ```sh
   echo "OPEN_SHIP_HOST=docker" >> .env
   echo "ALCHEMY_STATE_PASSPHRASE=$(openssl rand -base64 32)" >> .env
   echo "ANTHROPIC_API_KEY=<key>" >> .env
   ```

   **Done when:** `.env` has the three lines.

4. Write `open-ship.yml` in the clone. It has no `sandbox` block. `repo_defaults` gives each Repo with no `.open-ship/config.yml` a Review when a pull request opens (see [Default Repo config](../review.md#default-repo-config)):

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

5. Install Caddy, and give it the domain of the Instance. Caddy gets the HTTPS certificate when GitHub or you first open the domain:

   ```sh
   sudo apt-get install -y caddy
   printf 'open-ship.example.com {\n\treverse_proxy localhost:3000\n}\n' | sudo tee /etc/caddy/Caddyfile
   sudo systemctl reload caddy
   ```

   Use your domain in place of `open-ship.example.com`.

   **Done when:** `systemctl is-active caddy` prints `active`.

6. Create the GitHub App with `setup`. Give it the public URL and the organization `acme`: `setup` serves its local page on port 3000 of the VPS. Open an SSH tunnel from your computer first, so that your browser reaches it: `ssh -L 3000:localhost:3000 <user>@<VPS address>`.

   ```sh
   bun src/cli.ts setup --url https://open-ship.example.com --org acme
   ```

   Open the local page that `setup` prints, `http://localhost:3000`. Select **Continue to GitHub**. GitHub can first ask you to confirm access with the page **Confirm access**. GitHub then shows the app settings with the name `open-ship-acme`. When GitHub says that the name is taken, change it. Select **Create GitHub App for acme**. GitHub sends you back to the local page.

   **Done when:** `setup` prints the link that installs the app. In the clone, `data/github-app/` has `private-key.pem`, `webhook-secret` and `client-secret`, and `open-ship.yml` has a `github` block with `app_id`.

7. Give the keys of the app to the deploy. Add the keys to `.env`:

   ```sh
   printf 'GITHUB_APP_PRIVATE_KEY="%s"\n' "$(cat data/github-app/private-key.pem)" >> .env
   printf 'GITHUB_WEBHOOK_SECRET=%s\n' "$(cat data/github-app/webhook-secret)" >> .env
   printf 'GITHUB_CLIENT_SECRET=%s\n' "$(cat data/github-app/client-secret)" >> .env
   ```

   In `open-ship.yml`, keep `app_id` as `setup` wrote it, and replace the lines `private_key_file` and `webhook_secret_file` with the variables. The container of the Instance does not have the key files of your computer, so it reads the keys from the variables (see [The GitHub App on an Instance stack](../hosting.md#the-github-app-on-an-instance-stack)):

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

8. Deploy the Instance stack. The deploy prints the plan and asks you to approve it. The first deploy builds the image on the computer and starts one container with one Docker volume. It takes some minutes:

   ```sh
   bun alchemy deploy --stage prod
   ```

   **Done when:** the deploy ends with `Done:`, and `curl https://open-ship.example.com/healthz` answers `{"status":"ok"}`.

9. Open the link that `setup` printed, and install the app on the organization `acme`. Select the Repo `acme/app`. Open Ship serves only the Repos that `repos` lists.

   **Done when:** the settings of `acme/app` on GitHub list the app under **GitHub Apps**.

10. In `acme/app`, push a branch with a small code change, and open a pull request that is not a draft.

   **Done when:** the pull request has the `Open Ship Review` Check. Its title goes from `Review queued` to `Review in progress`, and then to the result: `No findings`, or the count of Findings, such as `2 findings: 1 Important, 1 Nit`. Each Finding on a line of the diff is a review comment on that line.

## What you have now

An Instance stack runs on the VPS, with the Instance at `https://open-ship.example.com` and the GitHub App `open-ship-acme` in the organization `acme`. Each new pull request in `acme/app` gets one Review, and the Review posts the `Open Ship Review` Check and its Findings. Keep the folder `.alchemy/` of the clone and the passphrase: each later deploy needs them. Do not share or commit `.alchemy/`: its logs can hold secrets.

Tutorials 02 to 07 continue on the Fly Instance of tutorial 01. Follow them on the VPS as [the list of tutorial 08](08-home-server.md#tutorials-02-to-07-on-a-home-server) tells, with your domain in place of the Funnel URL.

## Next

- [Docker on one machine](../hosting/docker.md): the logs, what the machine exposes, and how to remove the stack.
- [Back up and restore the data folder](../hosting/backup.md#on-docker): copy the Docker volume of the Instance.
- [02: A Review tuned for your team](02-tune-review.md): the next tutorial.