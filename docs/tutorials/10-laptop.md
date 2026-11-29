# 10: A first Review from your Linux laptop

This tutorial takes you from a Linux laptop with Docker to a Review on a pull request in `acme/app`. [Tutorial 08](08-home-server.md) does the same on a computer that stays on, and [tutorial 09](09-vps.md) does it on a VPS. A laptop sleeps, for example when you close its lid, and it moves between networks. The Instance works only while the laptop is awake (see [On a laptop](../hosting/home-server.md#on-a-laptop)). You run the prebuilt image under Docker Compose, with the data folder in the Docker volume `open-ship-data`. Tailscale Funnel gives the Instance a public HTTPS URL that stays the same on each network and after a reboot. You create the GitHub App in the organization `acme` from the setup page of the Instance. Then you install the app on `acme/app`, and open a pull request.

## Before you start

- A laptop with a Linux distribution that uses systemd, on amd64 or arm64. The prebuilt image has a build for each of the two architectures, so you build nothing on the laptop.
- Docker Engine and the Compose plugin. Install them from [the Docker Engine install docs](https://docs.docker.com/engine/install/) or from the package of your distribution. Docker Desktop for Linux runs Docker in a VM. Its socket and its published ports are different from those of Docker Engine, so this tutorial does not use Docker Desktop.
- A [Tailscale](https://tailscale.com) account.
- An Anthropic API key. It pays for the model calls of the Instance (see [Credentials and Spend](../credentials.md) for other providers and for Subscription sign-ins).
- Owner access to the organization `acme` on GitHub, so that you can create a GitHub App in it. The dashboard and Personal sign-ins in [tutorial 06](06-spend-and-payers.md) need the app in the organization.
- The Repo `acme/app`, with write access.

This tutorial sets up no Sandbox. The Steward is off in the Default Repo config, so no Steward round runs before you turn it on.

[Home server](../hosting/home-server.md) gives the `compose.yaml` and the image version that these steps run. Its section [On a laptop](../hosting/home-server.md#on-a-laptop) tells what changes on a laptop. Run each `docker compose` command of this tutorial in the folder of the Instance.

## Steps

1. Turn on the Docker service, so that Docker starts at boot:

   ```sh
   sudo systemctl enable --now docker
   ```

   Keep the sleep settings and the firmware of the laptop as they are (see [On a laptop](../hosting/home-server.md#on-a-laptop)).

   **Done when:** `systemctl is-enabled docker` prints `enabled`, and `docker compose version` prints `Docker Compose version` and a version number.

2. Add your user to the `docker` group. The `docker` commands of this tutorial then run with no `sudo`. The [Linux post-installation steps](https://docs.docker.com/engine/install/linux-postinstall/) of Docker give the same command:

   ```sh
   sudo usermod -aG docker $USER
   ```

   **Warning:** each member of the `docker` group can control the Docker daemon, and that gives root on the laptop. Add only users that you trust with root.

   Sign out and sign in again, so that your session gets the group.

   **Done when:** `docker run --rm hello-world` with no `sudo` prints `Hello from Docker!`.

3. Install Tailscale from [the Tailscale download page for Linux](https://tailscale.com/download/linux). Some packages, such as the Arch Linux package, do not turn on the Tailscale service. Turn it on, then sign in to your Tailscale account:

   ```sh
   sudo systemctl enable --now tailscaled
   sudo tailscale up
   ```

   The command prints a link. Open it, and sign in.

   **Done when:** `systemctl is-enabled tailscaled` prints `enabled`, and `tailscale status` lists the laptop.

4. Make a folder for the Instance, such as `~/open-ship`. Add the `compose.yaml` from step 2 of [Home server](../hosting/home-server.md) to it, and keep its `image` line. Put the Anthropic API key in `.env` in the same folder:

   ```sh
   ANTHROPIC_API_KEY=<key>
   ```

   The `compose.yaml` publishes port 3000. When a dev server on the laptop uses port 3000, change the host port as [When port 3000 is taken](../hosting/home-server.md#when-port-3000-is-taken) tells. Then use the new port in the `curl` of step 6 and in the `tailscale funnel` command of step 7.

   **Done when:** the folder has `compose.yaml` and `.env`.

5. Write `open-ship.yml` in the same folder, as step 3 of [Home server](../hosting/home-server.md) gives it. It has no `github` block, so the Instance starts in Setup state. It has no `sandbox` block. Set `repos` to the Repo of this tutorial, and keep the other lines:

   ```yaml
   # open-ship.yml (part): set repos, keep the other lines
   repos:
     - acme/app
   ```

   The container reads this file but cannot change it. The setup page writes the GitHub App to the volume `open-ship-data`.

   **Done when:** `ls -l open-ship.yml` prints one line that starts with `-`, so `open-ship.yml` is a file. `docker compose config --quiet` prints nothing.

6. Start the Instance:

   ```sh
   docker compose up -d
   ```

   **Done when:** `curl http://localhost:3000/healthz` answers `{"status":"setup"}`. The output of `docker compose logs open-ship` shows `No GitHub App is set, so Open Ship waits for setup.` The Instance is in Setup state: it answers only the setup page and the health check.

7. Give the Instance a public URL. Tailscale Funnel forwards `https://<machine>.<tailnet>.ts.net` to port 3000 of the laptop, and `--bg` keeps the setting after a reboot. `<machine>` is the name of the laptop in Tailscale, and `<tailnet>` is the name of your tailnet:

   ```sh
   sudo tailscale funnel --bg 3000
   ```

   When Funnel is off for your tailnet, the command prints a link to turn it on, and waits. Open the link, and select **Enable Funnel**. The command then continues. GitHub sends webhooks to the public URL. Before you continue, read [What the public URL exposes](../hosting/home-server.md#what-the-public-url-exposes).

   **Done when:** `tailscale funnel status` names `https://<machine>.<tailnet>.ts.net`, and `curl https://<machine>.<tailnet>.ts.net/healthz` answers `{"status":"setup"}`. A new name can take some minutes before the public DNS finds it. When only the `curl` of step 6 answers, look for the fault in the Funnel.

8. Find the setup URL in `docker compose logs open-ship`, such as `http://0.0.0.0:3000/setup?token=<token>`. Open it with the Funnel URL in place of `http://0.0.0.0:3000`: `https://<machine>.<tailnet>.ts.net/setup?token=<token>`. The token in the URL is the Setup token. Under **Change the settings**, type `https://<machine>.<tailnet>.ts.net` in **Public URL of the Instance**. Type `acme` in **Organization**, and select **Use these settings**.

   **Done when:** the page **Create the Open Ship GitHub App** says that GitHub sends webhooks to `https://<machine>.<tailnet>.ts.net/webhooks/github`. It also says that the app belongs to the organization `acme`.

9. Select **Continue to GitHub**. GitHub can first show the page **Confirm access**. Confirm with a passkey or with another method that the page gives. GitHub then shows the app settings with the name `open-ship-acme`. When GitHub says that the name is taken, change it. Select **Create GitHub App for acme**. GitHub sends you back to the Instance.

   **Done when:** the page **GitHub App created** says `Restart (redeploy) the Instance: it then reads the app from that folder`. The output of `docker compose logs open-ship` has a line that starts with `Created the GitHub App <name> (app ID <id>) in /data/github-app.` In this line, `<name>` is the name of the GitHub App, such as `open-ship-acme`.

10. Restart the Instance. Do not change `open-ship.yml`. The Instance wrote the app ID and the app keys to `/data/github-app/` in the volume `open-ship-data`. At start, it reads the GitHub App from there.

    ```sh
    docker compose restart
    ```

    **Done when:** `docker compose logs --tail 5 open-ship` shows `Open Ship listening on`. `curl https://<machine>.<tailnet>.ts.net/healthz` answers `{"status":"ok"}`.

11. On the page **GitHub App created**, select **install the app**. Install it on the organization `acme`, and select the Repo `acme/app`. Open Ship serves only the Repos that `repos` lists.

    **Done when:** the settings of `acme/app` on GitHub list the app under **GitHub Apps**.

12. Keep the laptop awake. In `acme/app`, push a branch with a small code change, and open a pull request that is not a draft. The Review comes from `repo_defaults` in `open-ship.yml`. It gives each Repo with no `.open-ship/config.yml` a Review when a pull request opens (see [Default Repo config](../review.md#default-repo-config)).

    **Done when:** the pull request has the `Open Ship Review` Check. Its title goes from `Review queued` to `Review in progress`, and then to the result. The result is `No findings`, or the count of Findings, such as `2 findings: 1 Important, 1 Nit`. Each Finding on a line of the diff is a review comment on that line.

## What you have now

An Instance runs on your laptop at `https://<machine>.<tailnet>.ts.net`, with the GitHub App `open-ship-acme` in the organization `acme`. It works while the laptop is awake, and it starts again after a reboot. Each new pull request in `acme/app` gets one Review. The Review posts the `Open Ship Review` Check and its Findings. The Instance config is `open-ship.yml` in the folder of the Instance, and the data is in the volume `open-ship-data`.

While the laptop sleeps or is offline, GitHub cannot deliver webhooks, and it does not send them again by itself. [While the laptop sleeps or is offline](../hosting/home-server.md#while-the-laptop-sleeps-or-is-offline) gives three ways to get a missed Review back. To stop the Instance and turn off the Funnel, see [Stop and start the Instance](../hosting/home-server.md#stop-and-start-the-instance).

## Tutorials 02 to 07 on a laptop

Tutorials 02 to 07 continue on the Fly Instance of tutorial 01. On a laptop, follow them with the changes in [Tutorials 02 to 07 on a home server](08-home-server.md#tutorials-02-to-07-on-a-home-server). The links of that list to the home-server page apply to a laptop too. For the Steward in tutorial 03, follow [The Steward on a home server](../hosting/home-server.md#the-steward-on-a-home-server) with its Linux values. The Sandboxes then run on the `docker` Sandbox backend of the laptop.

## Next

- [On a laptop](../hosting/home-server.md#on-a-laptop): missed Reviews while the laptop sleeps, a taken port 3000, and how to stop and start the Instance.
- [Move to a computer that stays on](../hosting/home-server.md#move-to-a-computer-that-stays-on): move the Instance to a home server or a VPS, and change the webhook URL of the GitHub App.
- [Home server](../hosting/home-server.md): the image version, and how to deploy a newer one.
- [Configure an Instance](../configure.md): the setup page, `check-config`, and how to turn an Agent off.
- [Review](../review.md): when a Review starts, the Review Commands, and Review instructions.
- [02: A Review tuned for your team](02-tune-review.md): the next tutorial, with the changes above.
