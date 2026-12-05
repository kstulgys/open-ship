# Hetzner

With `OPEN_SHIP_HOST=hetzner`, the Instance stack runs on Hetzner Cloud: one `cx23` server with Ubuntu 24.04, and one volume of 10 GB at `/data`. Cloud-init installs Docker on the server. The deploy then sends the name of the release image and the environment over SSH, and runs the image under systemd. The secrets go into a file that only root on the server can read. The Instance is at `http://<server address>:3000` (`OPEN_SHIP_PORT`), and the deploy prints this address as `url`.

The maintainers have not deployed this host on a real Hetzner server yet. Tell them what you find in an issue.

## Before you start

- A Hetzner Cloud project and an API token of it in `HCLOUD_TOKEN`.
- Bun 1.4.5 or later, and git.
- A clone of this repository at the release tag, with `bun install` done (see [What the stack needs](../hosting.md#what-the-stack-needs)). The server runs the image of the version in `package.json` of the clone, such as `ghcr.io/kstulgys/open-ship:0.5.0`. `OPEN_SHIP_IMAGE` names another image.
- HTTPS in front of the server. The server answers on plain HTTP with no certificate. GitHub signs each webhook, but it does not encrypt one that it sends to a plain HTTP URL, and the dashboard sign-in needs HTTPS. Use a domain and a Hetzner Load Balancer with a managed certificate, or another TLS proxy, and give its URL to the GitHub App.

## Deploy

1. Write `.env` in the clone:

   ```sh
   echo "OPEN_SHIP_HOST=hetzner" >> .env
   echo "HCLOUD_TOKEN=<token>" >> .env
   echo "ALCHEMY_STATE_PASSPHRASE=$(openssl rand -base64 32)" >> .env
   echo "ANTHROPIC_API_KEY=<key>" >> .env
   ```

   `OPEN_SHIP_REGION` sets the Hetzner location of the server and its volume, such as `fsn1`. The default is `nbg1`.

2. Write `open-ship.yml`, create the GitHub App with the HTTPS URL as [The GitHub App on an Instance stack](../hosting.md#the-github-app-on-an-instance-stack) tells, and deploy:

   ```sh
   bun alchemy deploy --stage prod
   ```

   The deploy waits until the Instance on the server answers `/healthz`.

   **Done when:** the deploy ends with `Done:` and prints `url`, and `curl <HTTPS URL>/healthz` answers `{"status":"ok"}`.

To change the Instance config, see [Change the Instance config](../hosting.md#change-the-instance-config). The log of the Instance is in the journal of the systemd unit `open-ship` on the server.

## The Steward on Hetzner

The container of the Instance gets no Docker socket on this host, so the `docker` Sandbox backend cannot start a Sandbox on the server. Use a hosted Sandbox backend (`sprites`, `e2b` or `remote`), or a remote Docker host with `sandbox.docker_host` (see [Remote Sandboxes](../steward/remote-sandboxes.md)).

## Remove the stack

The stage `prod` is protected, so a destroy keeps the volume. To remove everything, deploy once with another list of protected stages, then destroy:

```sh
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy deploy --stage prod
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy destroy --stage prod
```
