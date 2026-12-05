# Fly

With `OPEN_SHIP_HOST=fly`, the Instance stack runs on Fly.io. The Rivet engine runs on Fly Machines with a volume each, and keeps its object data in a Tigris bucket. The pool of nodes runs on Fly Machines, and the server is a Fly app at `https://<app>.fly.dev`. Fly builds the images, so your computer needs no Docker. [Tutorial 01](../tutorials/01-first-review.md) follows these steps.

## Before you start

- A Fly account with a card on file.
- A Fly organization token in `FLY_API_TOKEN`. Make one in the Fly dashboard under **Tokens**, or with `fly tokens create org`.
- Bun 1.4.5 or later, and git.
- A clone of this repository at the release tag, with `bun install` done (see [What an Instance stack needs](../hosting.md#what-an-instance-stack-needs)).

## Deploy

1. Write `.env` in the clone:

   ```sh
   echo "OPEN_SHIP_HOST=fly" >> .env
   echo "FLY_API_TOKEN=<token>" >> .env
   echo "ALCHEMY_STATE_PASSPHRASE=$(openssl rand -base64 32)" >> .env
   echo "ANTHROPIC_API_KEY=<key>" >> .env
   ```

   `OPEN_SHIP_REGION` sets the Fly region of the server, such as `ams`. The default is `iad`.

2. Write `open-ship.yml` with no `github` block, and deploy once to learn the URL of the server:

   ```sh
   bun alchemy deploy --stage prod
   ```

   **Done when:** the deploy ends with `Done:` and prints `url`, such as `https://<app>.fly.dev`, and `curl https://<app>.fly.dev/healthz` answers `{"status":"setup"}`.

3. Create the GitHub App with that URL, as [The GitHub App on an Instance stack](../hosting.md#the-github-app-on-an-instance-stack) tells, and deploy again.

   **Done when:** `curl https://<app>.fly.dev/healthz` answers `{"status":"ok"}`.

To change the Instance config, see [Change the Instance config](../hosting.md#change-the-instance-config). Each secret of the deploy becomes a secret of the Fly app, out of the Machine config. To read the `RIVET_*` values for `import-0.3`, see [Reach the Instance stack from your computer](../hosting.md#reach-the-instance-stack-from-your-computer): on Fly, `RIVET_ENDPOINT` is the public URL of the Rivet engine.

## The Steward on Fly

A Fly Machine has no Docker daemon, so the Steward runs its Sandboxes off the nodes. The `sprites` backend runs each round in a Fly Sprite, with a Sprites token from the same Fly account (see [Sprites](../steward/remote-sandboxes.md#sprites)). [Tutorial 03](../tutorials/03-steward.md) turns it on. For E2B or a remote Sandbox service, see [Remote Sandboxes](../steward/remote-sandboxes.md).

## Remove the stack

The stage `prod` is protected, so a destroy keeps the Rivet engine and its storage. To remove everything, deploy once with another list of protected stages, then destroy:

```sh
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy deploy --stage prod
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy destroy --stage prod
```
