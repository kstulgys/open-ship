# 08: A first Review from a home server

This tutorial takes you from an empty Mac mini to a Review on a pull request in `acme/app`. [Tutorial 01](01-first-review.md) does the same on Fly. You run the prebuilt image under Docker Compose, with the data folder in a named Docker volume. Tailscale Funnel gives the Instance a public HTTPS URL, so you need no domain and no change on your router. You create the GitHub App in the organization `acme` from the setup page of the Instance. Then you install the app on `acme/app`, and open a pull request. A Linux computer with Docker Engine follows the same steps. Each step gives the Linux form where it differs. On a Linux laptop, follow [tutorial 10](10-laptop.md). Tutorial 10 keeps the sleep settings of the laptop.

## Before you start

- A Mac mini with Apple Silicon that can stay on, with an administrator account. Or a Linux computer with Docker Engine and the Compose plugin.
- On macOS, a Docker runtime: [OrbStack](https://orbstack.dev) or [Docker Desktop](https://www.docker.com/products/docker-desktop/). The prebuilt image has a `linux/arm64` build, so you build nothing on the Mac.
- A [Tailscale](https://tailscale.com) account, and Tailscale on the computer, signed in to it.
- An Anthropic API key. It pays for the model calls of the Instance (see [Credentials and Spend](../credentials.md) for other providers and for Subscription sign-ins).
- Owner access to the organization `acme` on GitHub, so that you can create a GitHub App in it. The dashboard and Personal sign-ins in [tutorial 06](06-spend-and-payers.md) need the app in the organization.
- The Repo `acme/app`, with write access.

This tutorial sets up no Sandbox. The Steward is off in the Default Repo config, so no Steward round runs before you turn it on.

[Home server](../hosting/home-server.md) gives the `compose.yaml` and the image version that these steps run. Run each `docker compose` command of this tutorial in the folder of the Instance.

## Steps

1. Keep the computer on. An Instance that sleeps gets no webhooks. On macOS, turn off sleep and turn on start after a power failure:

   ```sh
   sudo pmset -a sleep 0
   sudo pmset -a autorestart 1
   ```

   In the settings of OrbStack or Docker Desktop, turn on the start at login. The Docker runtime starts only after a person signs in on the Mac. To start it with no person at the Mac, set **Automatically log in as**. It is in **System Settings** > **Users & Groups**, and macOS gives it only when FileVault is off. Step 1 of [Home server](../hosting/home-server.md) gives the same settings in **System Settings**. On Linux, turn on the Docker service and turn off sleep. Then set the firmware to power on after a power failure:

   ```sh
   sudo systemctl enable --now docker
   sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
   ```

   **Done when:** `pmset -g` shows `sleep` with `0` and `autorestart` with `1`. On Linux, `systemctl is-enabled docker` prints `enabled`, and `systemctl is-enabled sleep.target` prints `masked`.

2. Make a folder for the Instance, such as `~/open-ship`. Add the `compose.yaml` from step 2 of [Home server](../hosting/home-server.md) to it, and keep its `image` line. Put the Anthropic API key in `.env` in the same folder:

   ```sh
   ANTHROPIC_API_KEY=<key>
   ```

   **Done when:** the folder has `compose.yaml` and `.env`.

3. Write `open-ship.yml` in the same folder, as step 3 of [Home server](../hosting/home-server.md) gives it. It has no `github` block, so the Instance starts in Setup state. It has no `sandbox` block. Set `repos` to the Repo of this tutorial, and keep the other lines:

   ```yaml
   # open-ship.yml (part): set repos, keep the other lines
   repos:
     - acme/app
   ```

   The container reads this file but cannot change it. The setup page writes the GitHub App to the data volume.

   **Done when:** `ls -l open-ship.yml` prints one line that starts with `-`, so `open-ship.yml` is a file. `docker compose config --quiet` prints nothing.

4. Start the Instance:

   ```sh
   docker compose up -d
   ```

   **Done when:** `curl http://localhost:3000/healthz` answers `{"status":"setup"}`. The output of `docker compose logs open-ship` shows `No GitHub App is set, so Open Ship waits for setup.` The Instance is in Setup state: it answers only the setup page and the health check.

5. Give the Instance a public URL. Tailscale Funnel forwards `https://<machine>.<tailnet>.ts.net` to port 3000 of the computer, and `--bg` keeps the setting after a reboot. `<machine>` is the name of the computer in Tailscale, and `<tailnet>` is the name of your tailnet. On Linux, run the command with `sudo`:

   ```sh
   tailscale funnel --bg 3000
   ```

   When Funnel is off for your tailnet, the command prints a link to turn it on, and waits. Open the link, and select **Enable Funnel**. The command then continues. Cloudflare Tunnel and port forwarding to a reverse proxy with HTTPS also give a public URL (see [Home server](../hosting/home-server.md)). GitHub sends webhooks to the public URL. Before you continue, read [What the public URL exposes](../hosting/home-server.md#what-the-public-url-exposes).

   **Done when:** `curl https://<machine>.<tailnet>.ts.net/healthz` answers `{"status":"setup"}`. A new name can take some minutes before the public DNS finds it.

6. Find the setup URL in `docker compose logs open-ship`, such as `http://0.0.0.0:3000/setup?token=<token>`. Open it with the Funnel URL in place of `http://0.0.0.0:3000`: `https://<machine>.<tailnet>.ts.net/setup?token=<token>`. The token in the URL is the Setup token. Under **Change the settings**, type `https://<machine>.<tailnet>.ts.net` in **Public URL of the Instance**. Type `acme` in **Organization**, and select **Use these settings**.

   **Done when:** the page **Create the Open Ship GitHub App** says that GitHub sends webhooks to `https://<machine>.<tailnet>.ts.net/webhooks/github`. It also says that the app belongs to the organization `acme`.

7. Select **Continue to GitHub**. GitHub can first show the page **Confirm access**. Confirm with a passkey or with another method that the page gives. GitHub then shows the app settings with the name `open-ship-acme`. When GitHub says that the name is taken, change it. Select **Create GitHub App for acme**. GitHub sends you back to the Instance.

   **Done when:** the page **GitHub App created** says `Restart (redeploy) the Instance: it then reads the app from that folder`. The output of `docker compose logs open-ship` has a line that starts with `Created the GitHub App <name> (app ID <id>) in /data/github-app.` In this line, `<name>` is the name of the GitHub App, such as `open-ship-acme`.

8. Restart the Instance. Do not change `open-ship.yml`. The Instance wrote the app ID and the app keys to `/data/github-app/` on the volume. At start, it reads the GitHub App from there.

   ```sh
   docker compose restart
   ```

   **Done when:** `docker compose logs --tail 5 open-ship` shows `Open Ship listening on`. `curl https://<machine>.<tailnet>.ts.net/healthz` answers `{"status":"ok"}`.

9. On the page **GitHub App created**, select **install the app**. Install it on the organization `acme`, and select the Repo `acme/app`. Open Ship serves only the Repos that `repos` lists.

   **Done when:** the settings of `acme/app` on GitHub list the app under **GitHub Apps**.

10. In `acme/app`, push a branch with a small code change, and open a pull request that is not a draft. The Review comes from `repo_defaults` in `open-ship.yml`. It gives each Repo with no `.open-ship/config.yml` a Review when a pull request opens (see [Default Repo config](../review.md#default-repo-config)).

    **Done when:** the pull request has the `Open Ship Review` Check. Its title goes from `Review queued` to `Review in progress`, and then to the result. The result is `No findings`, or the count of Findings, such as `2 findings: 1 Important, 1 Nit`. Each Finding on a line of the diff is a review comment on that line.

## What you have now

An Instance runs on your computer at `https://<machine>.<tailnet>.ts.net`, with the GitHub App `open-ship-acme` in the organization `acme`. It starts again after a reboot or a power failure. Each new pull request in `acme/app` gets one Review. The Review posts the `Open Ship Review` Check and its Findings. The Instance config is `open-ship.yml` in the folder of the Instance, and the data is in the Docker volume `open-ship-data`.

## Tutorials 02 to 07 on a home server

Tutorials 02 to 07 continue on the Fly Instance of tutorial 01. On a home server, follow them with these changes:

- In place of `fly secrets set OPEN_SHIP_CONFIG_YAML=- < open-ship.yml`, do [Change the Instance config](../hosting/home-server.md#change-the-instance-config). Edit `open-ship.yml`, then run `docker compose up -d --force-recreate open-ship`.
- In place of `fly secrets set <NAME>=<value>`, add the line `<NAME>=<value>` to `.env`. Then make a new container in the same way.
- In place of `fly logs --no-tail`, run `docker compose logs open-ship`. In place of `https://<app>.fly.dev`, use the Funnel URL.
- In tutorial 03, do [The Steward on a home server](../hosting/home-server.md#the-steward-on-a-home-server) in place of step 1. The Steward then runs its Sandboxes on the `docker` Sandbox backend of the same computer. You need no Sprites token.

## Next

- [Home server](../hosting/home-server.md): the image version, and how to deploy a newer one. It also tells what the public URL exposes, and how to run the Steward.
- [Back up and move the Instance](../hosting/home-server.md#back-up-and-move-the-instance): copy the volume `open-ship-data`, or move the Instance to a new computer.
- [Configure an Instance](../configure.md): the setup page, `check-config`, and how to turn an Agent off.
- [Review](../review.md): when a Review starts, the Review Commands, and Review instructions.
- [02: A Review tuned for your team](02-tune-review.md): the next tutorial, with the changes above.
