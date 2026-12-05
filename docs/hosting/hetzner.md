# Hetzner

With `OPEN_SHIP_HOST=hetzner`, the Instance stack runs on Hetzner Cloud. The Rivet engine runs on a server with a volume, and the pool of nodes runs on servers. The server of the Instance runs on a `cx23` server of its own at `http://<address>:3000`. The deploy sends the secrets over SSH into an env file that only root on the server can read.

## Before you start

- A Hetzner Cloud project and an API token of it in `HCLOUD_TOKEN`.
- Bun 1.4.5 or later, and git.
- A clone of this repository at the release tag, with `bun install` done (see [What an Instance stack needs](../hosting.md#what-an-instance-stack-needs)).
- A domain, and HTTPS in front of port 3000 of the server, such as Caddy on that server or a load balancer with a certificate. GitHub sends webhooks only to a URL that it can reach.

## Deploy

1. Write `.env` in the clone:

   ```sh
   echo "OPEN_SHIP_HOST=hetzner" >> .env
   echo "HCLOUD_TOKEN=<token>" >> .env
   echo "ALCHEMY_STATE_PASSPHRASE=$(openssl rand -base64 32)" >> .env
   echo "ANTHROPIC_API_KEY=<key>" >> .env
   ```

   `OPEN_SHIP_REGION` sets the Hetzner location, such as `fsn1`. The default is `nbg1`.

2. Write `open-ship.yml`, create the GitHub App as [The GitHub App on an Instance stack](../hosting.md#the-github-app-on-an-instance-stack) tells, and deploy:

   ```sh
   bun alchemy deploy --stage prod
   ```

   **Done when:** the deploy ends with `Done:` and prints `url`, and `curl <url>/healthz` answers `{"status":"ok"}`.

To change the Instance config, see [Change the Instance config](../hosting.md#change-the-instance-config). To read the `RIVET_*` values for `import-0.3`, see [Reach the Instance stack from your computer](../hosting.md#reach-the-instance-stack-from-your-computer).

The maintainers checked this host with a plan only, which stops at the first call to the Hetzner API with a test token. Hetzner servers have no Docker daemon for the nodes, so the Steward needs a hosted Sandbox backend (see [Remote Sandboxes](../steward/remote-sandboxes.md)).

## Remove the stack

```sh
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy deploy --stage prod
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy destroy --stage prod
```
