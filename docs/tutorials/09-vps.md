# 09: A first Review on a VPS

This tutorial takes you from an empty Ubuntu VPS to a Review on a pull request in `acme/app`. [Tutorial 01](01-first-review.md) does the same on Fly, and [tutorial 08](08-home-server.md) does it on a computer of your own. You run the prebuilt image under Docker Compose, with the data folder in a named Docker volume. Caddy runs in the same compose file and gets an HTTPS certificate for a domain that points at the VPS. You create the GitHub App in the organization `acme` from the setup page of the Instance. Then you install the app on `acme/app`, and open a pull request.

## Before you start

- A VPS with Ubuntu 24.04 LTS on amd64 or arm64, at any provider. It needs a public IP address and SSH access as a user that can run `sudo`. The prebuilt image has a build for each of the two architectures, so you build nothing on the VPS.
- A domain or a subdomain that you can point at the VPS. This tutorial uses `open-ship.example.com`: put your domain in its place in each step. With no domain, follow [tutorial 08](08-home-server.md) on the VPS. Its Tailscale Funnel step gives a public URL on a VPS too.
- An Anthropic API key. It pays for the model calls of the Instance (see [Credentials and Spend](../credentials.md) for other providers and for Subscription sign-ins).
- Owner access to the organization `acme` on GitHub, so that you can create a GitHub App in it. The dashboard and Personal sign-ins in [tutorial 06](06-spend-and-payers.md) need the app in the organization.
- The Repo `acme/app`, with write access.

This tutorial sets up no Sandbox. The Steward is off in the Default Repo config, so no Steward round runs before you turn it on.

[VPS with Docker Compose](../hosting/compose.md) gives the `compose.yaml` and the image version that these steps run. Run each command of this tutorial on the VPS, and each `docker compose` command in the folder of the Instance.

## Steps

1. Install Docker Engine and the Compose plugin, as [Install Docker Engine on Ubuntu](https://docs.docker.com/engine/install/ubuntu/) tells. Docker Engine then starts each time the VPS boots.

   **Done when:** `docker compose version` prints `Docker Compose version` and a version number.

2. Turn on the firewall. Allow SSH first, so that you keep your SSH session:

   ```sh
   sudo ufw allow OpenSSH
   sudo ufw allow 80/tcp
   sudo ufw allow 443/tcp
   sudo ufw enable
   ```

   Each port that Docker publishes skips `ufw`. For this reason, the compose file publishes port 3000 only on `127.0.0.1`. Step 2 of [VPS with Docker Compose](../hosting/compose.md) tells more, and links to docs for other hardening.

   **Done when:** `sudo ufw status` shows `Status: active`, and shows `OpenSSH`, `80/tcp` and `443/tcp` with `ALLOW`.

3. At the DNS provider of your domain, set an A record for `open-ship.example.com` to the IPv4 address of the VPS. When the VPS has an IPv6 address, also set an AAAA record to it. Caddy asks Let's Encrypt for the certificate when it starts in step 6, and the request fails when the name does not point at the VPS.

   **Done when:** `getent hosts open-ship.example.com` on the VPS prints the IP address of the VPS. A new record can take some minutes before the public DNS finds it.

4. Make a folder for the Instance, such as `~/open-ship`. Add the `compose.yaml` and the `Caddyfile` from step 4 of [VPS with Docker Compose](../hosting/compose.md) to it. Keep the `image` line of `compose.yaml`, and put your domain in the `Caddyfile`. Put the Anthropic API key in `.env` in the same folder:

   ```sh
   ANTHROPIC_API_KEY=<key>
   ```

   **Done when:** the folder has `compose.yaml`, `Caddyfile` and `.env`.

5. Write `open-ship.yml` in the same folder, as step 5 of [VPS with Docker Compose](../hosting/compose.md) gives it. It has no `github` block, so the Instance starts in Setup state. It has no `sandbox` block. Set `repos` to the Repo of this tutorial, and keep the other lines:

   ```yaml
   # open-ship.yml (part): set repos, keep the other lines
   repos:
     - acme/app
   ```

   The container reads this file but cannot change it. The setup page writes the GitHub App to the data volume.

   **Done when:** `docker compose config --quiet` prints nothing.

6. Start the Instance and Caddy:

   ```sh
   docker compose up -d
   ```

   GitHub sends webhooks to the public URL. Before you continue, read [What the public URL exposes](../hosting/compose.md#what-the-public-url-exposes).

   **Done when:** `curl http://localhost:3000/healthz` answers `{"status":"setup"}`, and then `curl https://open-ship.example.com/healthz` answers `{"status":"setup"}`. The output of `docker compose logs open-ship` shows `No GitHub App is set, so Open Ship waits for setup.` When only the first `curl` answers, the fault is in Caddy, the DNS record or the firewall. `docker compose logs caddy` then shows the error of the certificate request.

7. Find the setup URL in `docker compose logs open-ship`, such as `http://0.0.0.0:3000/setup?token=<token>`. Open it with your domain in place of `http://0.0.0.0:3000`: `https://open-ship.example.com/setup?token=<token>`. The token in the URL is the Setup token. Under **Change the settings**, check that **Public URL of the Instance** is `https://open-ship.example.com`. Type `acme` in **Organization**, and select **Use these settings**.

   **Done when:** the page **Create the Open Ship GitHub App** says that GitHub sends webhooks to `https://open-ship.example.com/webhooks/github`. It also says that the app belongs to the organization `acme`.

8. Select **Continue to GitHub**. GitHub can first show the page **Confirm access**. Confirm with a passkey or with another method that the page gives. GitHub then shows the app settings with the name `open-ship-acme`. When GitHub says that the name is taken, change it. Select **Create GitHub App for acme**. GitHub sends you back to the Instance.

   **Done when:** the page **GitHub App created** says `Restart (redeploy) the Instance: it then reads the app from that folder`. The output of `docker compose logs open-ship` has a line that starts with `Created the GitHub App <name> (app ID <id>) in /data/github-app.` In this line, `<name>` is the name of the GitHub App, such as `open-ship-acme`.

9. Restart the Instance. Do not change `open-ship.yml`. The Instance wrote the app ID and the app keys to `/data/github-app/` on the volume. At start, it reads the GitHub App from there.

   ```sh
   docker compose restart
   ```

   **Done when:** `docker compose logs --tail 5 open-ship` shows `Open Ship listening on`. `curl https://open-ship.example.com/healthz` answers `{"status":"ok"}`.

10. On the page **GitHub App created**, select **install the app**. Install it on the organization `acme`, and select the Repo `acme/app`. Open Ship serves only the Repos that `repos` lists.

    **Done when:** the settings of `acme/app` on GitHub list the app under **GitHub Apps**.

11. In `acme/app`, push a branch with a small code change, and open a pull request that is not a draft. The Review comes from `repo_defaults` in `open-ship.yml`. It gives each Repo with no `.open-ship/config.yml` a Review when a pull request opens (see [Default Repo config](../review.md#default-repo-config)).

    **Done when:** the pull request has the `Open Ship Review` Check. Its title goes from `Review queued` to `Review in progress`, and then to the result. The result is `No findings`, or the count of Findings, such as `2 findings: 1 Important, 1 Nit`. Each Finding on a line of the diff is a review comment on that line.

## What you have now

An Instance runs on your VPS at `https://open-ship.example.com`, with the GitHub App `open-ship-acme` in the organization `acme`. Caddy renews the certificate, and both containers start again when the VPS boots. Each new pull request in `acme/app` gets one Review. The Review posts the `Open Ship Review` Check and its Findings. The Instance config is `open-ship.yml` in the folder of the Instance, and the data is in the Docker volume `open-ship-data`.

## Tutorials 02 to 07 on a VPS

Tutorials 02 to 07 continue on the Fly Instance of tutorial 01. On a VPS, follow them with the changes that [Tutorials 02 to 07 on a home server](08-home-server.md#tutorials-02-to-07-on-a-home-server) lists. Use your domain in place of the Funnel URL. The links to the home-server page in that list apply to a VPS too, because the folder of the Instance and the volume `open-ship-data` are the same. [Change the Instance config](../hosting/compose.md#change-the-instance-config) and [The Steward on a VPS](../hosting/compose.md#the-steward-on-a-vps) give the same steps for a VPS.

## Next

- [VPS with Docker Compose](../hosting/compose.md): the image version, and how to deploy a newer one. It also tells what the public URL exposes, and how to run the Steward.
- [Back up and move the Instance](../hosting/compose.md#back-up-and-move-the-instance): copy the volume `open-ship-data`, or move the Instance to a new VPS.
- [Configure an Instance](../configure.md): the setup page, `check-config`, and how to turn an Agent off.
- [Review](../review.md): when a Review starts, the Review Commands, and Review instructions.
- [02: A Review tuned for your team](02-tune-review.md): the next tutorial, with the changes above.
