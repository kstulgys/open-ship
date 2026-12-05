# 01: A first Review on a pull request

This tutorial takes you from an empty Fly account to a Review on a pull request in `acme/app`. You deploy the prebuilt image to one Fly Machine with `flyctl`. You create the GitHub App in the organization `acme` from the setup page of the Instance. Then you install the app on `acme/app`, and open a pull request. Fly runs the Instance, so you need no server and no Docker on your computer. The later tutorials continue on this Instance.

## Before you start

- A Fly account with a card on file. Fly deploys a public image only for an account with a card.
- `flyctl` on your computer, signed in with `fly auth login`.
- An Anthropic API key. It pays for the model calls of the Instance (see [Credentials and Spend](../credentials.md) for other providers and for Subscription sign-ins).
- Owner access to the organization `acme` on GitHub, so that you can create a GitHub App in it. The dashboard and Personal sign-ins in [tutorial 06](06-spend-and-payers.md) need the app in the organization.
- The Repo `acme/app`, with write access.

This tutorial sets up no Sandbox. The Steward is off in the Default Repo config, so no Steward round runs before [tutorial 03](03-steward.md) turns it on.

[Fly](../hosting/fly.md) gives the `fly.toml` and the image version that these steps deploy. To host the Instance on [Railway](../hosting/railway.md), [Docker Compose](../hosting/compose.md) or [Kubernetes](../hosting/kubernetes.md), follow that page in place of steps 1 to 5. Then continue at step 6 with the public URL of that host. To run the Instance on a computer of your own, such as a Mac mini, follow [tutorial 08](08-home-server.md) in place of this tutorial. To run it on a Linux VPS, follow [tutorial 09](09-vps.md). To try it on a Linux laptop, follow [tutorial 10](10-laptop.md).

## Steps

1. Make a folder for the Instance on your computer. Add the `fly.toml` from step 1 of [Fly](../hosting/fly.md) to it, and keep its `image` line. In `app`, put a name for the Fly app, such as `acme-open-ship`. Each Fly app has a name that no other Fly app has. This tutorial writes the name as `<app>`, and the domain of the Instance is `<app>.fly.dev`. Run each `fly` command of this tutorial in this folder. Create the Fly app:

   ```sh
   fly apps create <app>
   ```

   **Done when:** `fly apps create` prints `New app created: <app>`.

2. Create the volume for `/data`, in the region of `primary_region` in `fly.toml`, such as `ams`:

   ```sh
   fly volumes create open_ship_data --size 1 --region ams --yes
   ```

   **Done when:** `fly volumes list` shows `open_ship_data`.

3. Write `open-ship.yml` in the same folder, as step 3 of [Fly](../hosting/fly.md) gives it. It has no `github` block, so the Instance starts in Setup state. It has no `sandbox` block. Set `repos` to the Repo of this tutorial, and keep the other lines:

   ```yaml
   # open-ship.yml (part): set repos, keep the other lines
   repos:
     - acme/app
   ```

   Set the model API key and the Instance config as Fly secrets. `OPEN_SHIP_CONFIG_YAML=-` reads the value from standard input. `--stage` keeps each secret for the first Machine and starts no deploy:

   ```sh
   fly secrets set ANTHROPIC_API_KEY=<key> --stage
   fly secrets set OPEN_SHIP_CONFIG_YAML=- --stage < open-ship.yml
   ```

   **Done when:** `fly secrets list` shows `ANTHROPIC_API_KEY` and `OPEN_SHIP_CONFIG_YAML`.

4. Deploy one Machine. `--ha=false` makes no spare Machine (see [Run one replica only](../hosting.md#run-one-replica-only)):

   ```sh
   fly deploy --ha=false
   ```

   **Done when:** `fly logs --no-tail` shows `No GitHub App is set, so Open Ship waits for setup.` When the log says that `/data` is not writable, do [When `/data` is not writable](../hosting/fly.md#when-data-is-not-writable), and deploy again.

5. Call the health check on the Fly domain of the Instance:

   ```sh
   curl https://<app>.fly.dev/healthz
   ```

   **Done when:** the answer is `{"status":"setup"}`. The Instance is in Setup state: it answers only the setup page and the health check.

6. Find the setup URL in `fly logs --no-tail`, such as `http://0.0.0.0:3000/setup?token=<token>`. Open it with the Fly domain in place of `http://0.0.0.0:3000`: `https://<app>.fly.dev/setup?token=<token>`. The token in the URL is the Setup token. Under **Change the settings**, type `acme` in **Organization**, and select **Use these settings**.

   **Done when:** the page **Create the Open Ship GitHub App** says that GitHub sends webhooks to `https://<app>.fly.dev/webhooks/github`, and the app belongs to the organization `acme`.

7. Select **Continue to GitHub**. GitHub can first ask you to confirm access with the page **Confirm access**: confirm with a passkey or with another method that the page gives. GitHub then shows the app settings with the name `open-ship-acme`. When GitHub says that the name is taken, change it. Select **Create GitHub App for acme**. GitHub sends you back to the Instance.

   **Done when:** the page **GitHub App created** says `Restart (redeploy) the Instance: it then reads the app from that folder`, and `fly logs --no-tail` shows `Created the GitHub App <name> (app ID <id>) in /data/github-app. Restart (redeploy) the Instance: it then reads the app from that folder.` `<name>` is the name of the GitHub App, such as `open-ship-acme`.

8. Restart the Machine. Do not change `OPEN_SHIP_CONFIG_YAML`. The Instance wrote the app ID and the app keys to `/data/github-app/` on the volume, and at start it reads the GitHub App from there.

   ```sh
   fly apps restart <app>
   ```

   **Done when:** `fly logs --no-tail` shows `Open Ship listening on`, and `curl https://<app>.fly.dev/healthz` answers `{"status":"ok"}`.

9. On the page **GitHub App created**, select **install the app**. Install it on the organization `acme`, and select the Repo `acme/app`. Open Ship serves only the Repos that `repos` lists.

   **Done when:** the settings of `acme/app` on GitHub list the app under **GitHub Apps**.

10. In `acme/app`, push a branch with a small code change, and open a pull request that is not a draft. `repo_defaults` in `open-ship.yml` gives each Repo with no `.open-ship/config.yml` a Review when a pull request opens (see [Default Repo config](../review.md#default-repo-config)).

    **Done when:** the pull request has the `Open Ship Review` Check. Its title goes from `Review queued` to `Review in progress`, and then to the result: `No findings`, or the count of Findings, such as `2 findings: 1 Important, 1 Nit`. Each Finding on a line of the diff is a review comment on that line.

## What you have now

An Instance runs on one Fly Machine at `https://<app>.fly.dev`, with the GitHub App `open-ship-acme` in the organization `acme`. Each new pull request in `acme/app` gets one Review, and the Review posts the `Open Ship Review` Check and its Findings. The Instance config is `open-ship.yml` in your folder. The later tutorials change it as [Change the Instance config](../hosting/fly.md#change-the-instance-config) tells: edit `open-ship.yml`, then run `fly secrets set OPEN_SHIP_CONFIG_YAML=- < open-ship.yml`.

## Next

- [Fly](../hosting/fly.md): the image version, how to deploy a newer one, and the Steward on Fly.
- Other hosts: [Railway](../hosting/railway.md), [VPS with Docker Compose](../hosting/compose.md), [Kubernetes](../hosting/kubernetes.md) and a [Home server](../hosting/home-server.md).
- [Configure an Instance](../configure.md): the setup page, `check-config`, and how to turn an Agent off.
- [Review](../review.md): when a Review starts, the Review Commands, and Review instructions.
- [Steward](../steward.md): turn on the Steward in a Repo. On Fly, its Sandboxes run off the Instance host (see [The Steward on Fly](../hosting/fly.md#the-steward-on-fly)).
- [02: A Review tuned for your team](02-tune-review.md): the next tutorial.
