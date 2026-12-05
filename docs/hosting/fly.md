# Fly

With `OPEN_SHIP_HOST=fly`, the Instance stack runs on Fly.io: one Fly app with one Machine that runs the release image, and one Fly volume of 1 GB at `/data`. The Instance is at `https://<app>.fly.dev`. The deploy makes the name of the app from the stack, the stage and an ID, and prints the URL as `url`. Fly pulls the image, so your computer needs no Docker. [Tutorial 01](../tutorials/01-first-review.md) follows these steps.

The Machine has the default size of Fly, `shared-cpu-1x` with 256 MB of memory. It does not stop when it is idle: a Run goes on in the background after the webhook that started it.

## Before you start

- A Fly account with a card on file.
- A Fly organization token in `FLY_API_TOKEN`. Make one in the Fly dashboard under **Tokens**, or with `fly tokens create org`.
- Bun 1.4.5 or later, and git.
- A clone of this repository at the release tag, with `bun install` done (see [What the stack needs](../hosting.md#what-the-stack-needs)). The Machine runs the image of the version in `package.json` of the clone, such as `ghcr.io/kstulgys/open-ship:0.5.0`. `OPEN_SHIP_IMAGE` names another image.

## Deploy

1. Write `.env` in the clone:

   ```sh
   echo "OPEN_SHIP_HOST=fly" >> .env
   echo "FLY_API_TOKEN=<token>" >> .env
   echo "ALCHEMY_STATE_PASSPHRASE=$(openssl rand -base64 32)" >> .env
   echo "ANTHROPIC_API_KEY=<key>" >> .env
   ```

   `OPEN_SHIP_REGION` sets the Fly region of the Machine and its volume, such as `ams`. The default is `iad`.

2. Write `open-ship.yml` with no `github` block, and deploy once to learn the URL of the Instance:

   ```sh
   bun alchemy deploy --stage prod
   ```

   **Done when:** the deploy ends with `Done:` and prints `url`, such as `https://<app>.fly.dev`, and `curl https://<app>.fly.dev/healthz` answers `{"status":"setup"}`.

3. Create the GitHub App with that URL, as [The GitHub App on an Instance stack](../hosting.md#the-github-app-on-an-instance-stack) tells, and deploy again.

   **Done when:** `curl https://<app>.fly.dev/healthz` answers `{"status":"ok"}`.

To change the Instance config, see [Change the Instance config](../hosting.md#change-the-instance-config). Each secret of the deploy becomes a secret of the Fly app, out of the Machine config, and the Machine restarts when a secret changes. The log of the Instance is on the page of the app in the Fly dashboard.

## The Steward on Fly

A Fly Machine has no Docker daemon, so the Steward runs its Sandboxes off the Instance host. The `sprites` backend runs each round in a Fly Sprite, with a Sprites token from the same Fly account (see [Sprites](../steward/remote-sandboxes.md#sprites)). [Tutorial 03](../tutorials/03-steward.md) turns it on. For E2B, a remote Docker host or a remote Sandbox service, see [Remote Sandboxes](../steward/remote-sandboxes.md).

## Remove the stack

The stage `prod` is protected, so a destroy keeps the app, the Machine and the volume. To remove everything, deploy once with another list of protected stages, then destroy:

```sh
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy deploy --stage prod
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy destroy --stage prod
```
