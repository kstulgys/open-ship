# 01: A first Review on a pull request

This tutorial takes you from an empty Railway account to a Review on a pull request in `acme/app`. You deploy an Instance from the Railway template. You create the GitHub App in the organization `acme` from the setup page of the Instance. Then you install the app on `acme/app`, and open a pull request. Railway runs the Instance, so you need no server and no Docker on your computer. The later tutorials continue on this Instance.

## Before you start

- A Railway account.
- An Anthropic API key. It pays for the model calls of the Instance (see [Credentials and Spend](../credentials.md) for other providers and for Subscription sign-ins).
- An E2B API key. The Steward runs its Sandboxes on E2B, because Railway has no Docker daemon (see [E2B](../steward/remote-sandboxes.md#e2b)).
- Owner access to the organization `acme` on GitHub, so that you can create a GitHub App in it. The dashboard and Personal sign-ins in [tutorial 06](06-spend-and-payers.md) need the app in the organization.
- The Repo `acme/app`, with write access.

To host the Instance on Docker Compose, Fly or Kubernetes, replace steps 1 and 2 with [Host an Instance](../hosting.md).

## Steps

1. Open the Railway template: [railway.com/deploy/open-ship](https://railway.com/deploy/open-ship). Set `ANTHROPIC_API_KEY` and `E2B_API_KEY` to your keys. In `OPEN_SHIP_CONFIG_YAML`, set `repos` to the Repo of this tutorial, and keep the other lines:

   ```yaml
   # OPEN_SHIP_CONFIG_YAML (part): set repos, keep the other lines
   repos:
     - acme/app
   ```

   Deploy. The template adds the volume at `/data`, the health check and a public domain. It deploys the image version that [Railway](../hosting/railway.md) names.

   **Done when:** the deploy log of the service shows `No GitHub App is set, so Open Ship waits for setup.`

2. Find the public domain of the service in its settings on Railway, such as `https://<service>.up.railway.app`. Call the health check:

   ```sh
   curl https://<service>.up.railway.app/healthz
   ```

   **Done when:** the answer is `{"status":"setup"}`. The Instance is in Setup state: it answers only the setup page and the health check.

3. Find the setup URL in the deploy log, such as `http://0.0.0.0:3000/setup?token=<token>`. Open it with the public domain in place of `http://0.0.0.0:3000`: `https://<service>.up.railway.app/setup?token=<token>`. The token in the URL is the Setup token. Under **Change the settings**, type `acme` in **Organization**, and select **Use these settings**.

   **Done when:** the page **Create the Open Ship GitHub App** says that GitHub sends webhooks to `https://<service>.up.railway.app/webhooks/github`, and the app belongs to the organization `acme`.

4. Select **Continue to GitHub**. GitHub shows the app settings with the name `open-ship-acme`. When GitHub says that the name is taken, change it. Select **Create GitHub App for acme**. GitHub sends you back to the Instance.

   **Done when:** the page **GitHub App created** shows the `github` lines, and the deploy log shows `Created the GitHub App <app name> (app ID <id>). Restart the Instance to start Open Ship with it.`

5. Copy the `github` lines from the page into `OPEN_SHIP_CONFIG_YAML` on Railway, and deploy again. The Instance writes the app keys to `/data/github-app/` on the volume, but it cannot write to a variable, so you add the lines:

   ```yaml
   # OPEN_SHIP_CONFIG_YAML (part): the github lines from the setup page
   github:
     app_id: 123456
     private_key_file: /data/github-app/private-key.pem
     webhook_secret_file: /data/github-app/webhook-secret
   ```

   Use the `app_id` that your page shows.

   **Done when:** the deploy log shows `Open Ship listening on`, and `curl https://<service>.up.railway.app/healthz` answers `{"status":"ok"}`.

6. On the page **GitHub App created**, select **install the app**. Install it on the organization `acme`, and select the Repo `acme/app`. Open Ship serves only the Repos that `repos` lists.

   **Done when:** the settings of `acme/app` on GitHub list the app under **GitHub Apps**.

7. In `acme/app`, push a branch with a small code change, and open a pull request that is not a draft. The template config gives each Repo with no `.open-ship/config.yml` a Review when a pull request opens (see [Default Repo config](../review.md#default-repo-config)).

   **Done when:** the pull request has the `Open Ship Review` Check. Its title goes from `Review queued` to `Review in progress`, and then to the result: `No findings`, or the count of Findings, such as `2 findings: 1 Important, 1 Nit`. Each Finding on a line of the diff is a review comment on that line.

## What you have now

An Instance runs on Railway with the GitHub App `open-ship-acme` in the organization `acme`. Each new pull request in `acme/app` gets one Review, and the Review posts the `Open Ship Review` Check and its Findings.

## Next

- [Railway](../hosting/railway.md): the image version of the template, and how to deploy a newer one.
- [Configure an Instance](../configure.md): the setup page, `check-config`, and how to turn an Agent off.
- [Review](../review.md): when a Review starts, the Review Commands, and Review instructions.
- [Steward](../steward.md): turn on the Steward in a Repo. Its Sandboxes run on E2B.
- [02: A Review tuned for your team](02-tune-review.md): the next tutorial.
