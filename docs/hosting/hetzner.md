# Hetzner

With `OPEN_SHIP_HOST=hetzner`, the Instance stack runs on Hetzner Cloud. It is one `cx23` server with Ubuntu 24.04, and one volume of 10 GB at `/data`. Cloud-init installs Docker on the server. The deploy then sends the name of the release image and the environment over SSH. It runs the image under systemd. The secrets go into a file that only root on the server can read.

Caddy runs on the server in front of the Instance, and gets an HTTPS certificate from Let's Encrypt. The Instance listens only on `127.0.0.1` of the server, so each request goes through Caddy. With no `OPEN_SHIP_DOMAIN`, the Instance is at `https://<server address with dashes>.sslip.io`. An example is `https://203-0-113-7.sslip.io`. The DNS of sslip.io gives this name the address of the server, so you need no domain. The deploy prints the URL as `url`. [Tutorial 09](../tutorials/09-vps.md) follows the steps of this page.

The maintainers have not deployed this host on a real Hetzner server yet. Tell them what you find in an issue.

## Before you start

- A Hetzner Cloud project and an API token of it in `HCLOUD_TOKEN`.
- Bun 1.4.5 or later, and git.
- A clone of this repository at the release tag, with `bun install` done (see [What the stack needs](../hosting.md#what-the-stack-needs)). The server runs the image of the version in `package.json` of the clone, such as `ghcr.io/kstulgys/open-ship:0.5.0`. `OPEN_SHIP_IMAGE` names another image.

## Deploy

1. Write `.env` in the clone:

   ```sh
   echo "OPEN_SHIP_HOST=hetzner" >> .env
   echo "HCLOUD_TOKEN=<token>" >> .env
   echo "ALCHEMY_STATE_PASSPHRASE=$(openssl rand -base64 32)" >> .env
   echo "ANTHROPIC_API_KEY=<key>" >> .env
   ```

   `OPEN_SHIP_REGION` sets the Hetzner location of the server and its volume, such as `fsn1`. The default is `nbg1`.

   To use a domain of your own, such as `open-ship.example.com`, add `OPEN_SHIP_DOMAIN=open-ship.example.com` to `.env`. After the first deploy, point an A record of the domain at the address of the server. Caddy gets the certificate when the record resolves.

2. Write `open-ship.yml` with no `github` block, and deploy once to get the URL:

   ```sh
   bun alchemy deploy --stage prod
   ```

   The deploy waits until the Instance on the server answers `/healthz`.

   **Done when:** the deploy ends with `Done:` and prints `url`, and `curl <url>/healthz` answers `{"status":"setup"}`.

3. Create the GitHub App with the URL, and deploy again, as [The GitHub App on an Instance stack](../hosting.md#the-github-app-on-an-instance-stack) tells.

   **Done when:** the deploy ends with `Done:`, and `curl <url>/healthz` answers `{"status":"ok"}`.

To change the Instance config, see [Change the Instance config](../hosting.md#change-the-instance-config). The log of the Instance is in the journal of the systemd unit `open-ship` on the server.

## The Steward on Hetzner

The container of the Instance gets no Docker socket on this host. So the `docker` Sandbox backend cannot start a Sandbox on the server. Use a hosted Sandbox backend (`sprites`, `e2b` or `remote`), or a remote Docker host with `sandbox.docker_host` (see [Remote Sandboxes](../steward/remote-sandboxes.md)).

## Remove the stack

The stage `prod` is protected, so a destroy keeps the volume. To remove everything, deploy once with another list of protected stages, then destroy:

```sh
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy deploy --stage prod
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy destroy --stage prod
```
