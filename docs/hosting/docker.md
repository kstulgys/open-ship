# Docker on one machine

With `OPEN_SHIP_HOST=docker`, the Instance stack runs on one machine with Docker. It can be a home server such as a Mac mini, a Linux VPS or a Linux laptop. It needs no cloud account. The deploy builds the image from the `Dockerfile` of the clone. It starts one container with one named Docker volume at `/data`. The container restarts by itself after a crash and after a reboot. [Tutorial 08](../tutorials/08-home-server.md) follows these steps on a home server, and [tutorial 10](../tutorials/10-laptop.md) on a laptop. On a VPS, follow tutorial 08, with Caddy in place of Tailscale Funnel (see [A public URL](#a-public-url)).

## Before you start

- Docker Engine on Linux, or Docker Desktop on macOS. The machine needs no Compose plugin.
- Bun 1.4.5 or later and git.
- A public URL that forwards to port 3000 of the machine (see [A public URL](#a-public-url)).

## Deploy

1. Clone this repository at the release tag, and install its dependencies:

   ```sh
   git clone https://github.com/kstulgys/open-ship.git
   cd open-ship
   git checkout v0.5.0
   bun install
   ```

2. Write `.env` in the clone. Make the passphrase once, and keep a copy in a secret manager:

   ```sh
   echo "OPEN_SHIP_HOST=docker" >> .env
   echo "ALCHEMY_STATE_PASSPHRASE=$(openssl rand -base64 32)" >> .env
   echo "ANTHROPIC_API_KEY=<key>" >> .env
   ```

3. Write `open-ship.yml` in the clone (start from `open-ship.example.yml`). Create the GitHub App as [The GitHub App on an Instance stack](../hosting.md#the-github-app-on-an-instance-stack) tells. Then check the config:

   ```sh
   bun src/cli.ts check-config --skip-sandbox
   ```

4. Deploy:

   ```sh
   bun alchemy deploy --stage prod
   ```

   The first deploy builds the image on the machine, so it takes some minutes. A later deploy with no change to the clone, the config or a secret leaves the container as it is.

   **Done when:** the deploy ends with `Done:` and prints `url`, `container` and `volume`, and `curl http://localhost:3000/healthz` answers `{"status":"ok"}`.

To read the log of the Instance, use the name that the deploy prints as `container`:

```sh
docker logs <container>
```

To change the Instance config, see [Change the Instance config](../hosting.md#change-the-instance-config).

## A public URL

GitHub sends webhooks to `<public URL>/webhooks/github`. Two ways give the Instance a public HTTPS URL:

- Tailscale Funnel, on a home server or a laptop. It forwards `https://<machine>.<tailnet>.ts.net` to port 3000, and needs no domain and no change on your router. `--bg` keeps the setting after a reboot. On Linux, run it with `sudo`:

  ```sh
  tailscale funnel --bg 3000
  ```

- Caddy, on a VPS with a domain. Install Caddy from the package of your Linux distribution, and give it this Caddyfile. Caddy gets an HTTPS certificate for the domain:

  ```
  # /etc/caddy/Caddyfile
  open-ship.example.com {
  	reverse_proxy localhost:3000
  }
  ```

  Then run `sudo systemctl reload caddy`.

## What the machine exposes

Docker publishes port 3000 (`OPEN_SHIP_PORT`) on each network interface of the machine. On a VPS, the firewall `ufw` does not filter the ports that Docker publishes. Use the firewall of your VPS provider, and let in only ports 22, 80 and 443.

The public URL exposes the whole Instance, and each path has its own guard:

- `/webhooks/github`: the Instance accepts a webhook only with a valid signature from the webhook secret of the GitHub App.
- `/setup`: it answers only while the Instance waits for a GitHub App, and only with the Setup token.
- `/healthz`: it needs no sign-in, and it answers only the status.
- Each other path: the dashboard, when the Instance config has the `dashboard` block. The dashboard needs a GitHub sign-in of a Member. With no `dashboard` block, each other path answers `not found`.

## The Steward on Docker

The image has git and the docker CLI. The container mounts `/var/run/docker.sock`, the socket of the Docker daemon of the machine. It gets the group that owns the socket. So the `docker` Sandbox backend starts each Steward round in a container on the Docker of the Instance (see [Sandbox](../steward/sandbox.md)). The deploy reads the group from `/var/run/docker.sock` on the computer of the deploy. When the socket has another group in the container, set `OPEN_SHIP_DOCKER_GID` to its group ID. Add the `sandbox` lines to `open-ship.yml`, and deploy:

```yaml
# open-ship.yml (part): add the sandbox lines, keep the other lines
sandbox:
  backend: docker
```

> [!WARNING]
> RISK: the Docker socket gives root on the host to anything that can write to it. Only the Instance process uses it. The model commands run inside the Sandbox containers and never see it (see [Docker socket](../steward/sandbox.md#docker-socket)). Do not run the stack on a machine that holds data that the Instance must not reach.

A hosted Sandbox backend also works: `sprites`, `e2b` or `remote` (see [Remote Sandboxes](../steward/remote-sandboxes.md)), or a remote Docker host with `sandbox.docker_host`. With one of them, the Instance does not use the socket.

## On a laptop

A laptop runs the Instance only while it is awake. Keep its sleep settings. This fits one person or a small team that tries Open Ship.

- While the laptop sleeps or is offline, GitHub cannot deliver webhooks. It does not send a failed webhook again by itself. When the laptop is awake again, comment `@open-ship review` on a pull request that has no Review. Or redeliver the webhook from **Advanced** > **Recent Deliveries** in the settings of the GitHub App. GitHub keeps the deliveries of the past 3 days.
- A Run in progress stops while the laptop sleeps, and continues when the laptop wakes.
- When a dev server uses port 3000, set `OPEN_SHIP_PORT=3001` in `.env`, deploy, and run `tailscale funnel --bg 3001`. Give `setup` the option `--port 3001` too.
- To stop the Instance, stop its container. To start it, start the container again:

  ```sh
  docker stop <container>
  docker start <container>
  ```

When the Instance must run all the time, move it to a machine that stays on. Follow [Back up and restore the data folder](backup.md#on-docker) tells. The new machine has a new public URL. Set **Webhook URL** in the settings of the GitHub App to `<new URL>/webhooks/github`.

## Remove the stack

The stage `prod` is protected, so a destroy keeps the volume. To remove everything, deploy once with another list of protected stages, then destroy:

```sh
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy deploy --stage prod
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy destroy --stage prod
```
