# Docker on one machine

With `OPEN_SHIP_HOST=docker`, the Instance stack runs on one machine with Docker: a home server such as a Mac mini, a Linux VPS or a Linux laptop. It needs no cloud account. The deploy makes three Docker swarm services: the Rivet engine, the pool of nodes and the server. The Rivet engine keeps its data in a Docker volume, and the server has the data volume at `/data`. [Tutorial 08](../tutorials/08-home-server.md) follows these steps on a home server, [tutorial 09](../tutorials/09-vps.md) on a VPS, and [tutorial 10](../tutorials/10-laptop.md) on a laptop.

One engine on one disk is what Alchemy calls a development setup of Rivet. Open Ship accepts it for an Instance on one machine: the 0.3 Instance also kept all its state in one SQLite file on one volume. Back up the volumes as [Back up and restore an Instance stack](backup.md#on-docker) tells. For more than one engine, use [Fly](fly.md), [Hetzner](hetzner.md) or [Rivet Cloud](rivet-cloud.md).

## Before you start

- Docker Engine on Linux, or Docker Desktop on macOS. The machine needs no Compose plugin.
- Docker in swarm mode. `docker info --format '{{.Swarm.LocalNodeState}}'` prints `active` when it is. Else, turn it on once:

  ```sh
  docker swarm init --advertise-addr 127.0.0.1
  ```

- Bun 1.4.5 or later and git.
- A public URL that forwards to port 3000 of the machine (see [A public URL](#a-public-url)).

## Deploy

1. Clone this repository at the release tag, and install its dependencies:

   ```sh
   git clone https://github.com/kstulgys/open-ship.git
   cd open-ship
   git checkout v0.4.1
   bun install
   ```

2. Write `.env` in the clone. Make the passphrase once, and keep a copy in a secret manager:

   ```sh
   echo "OPEN_SHIP_HOST=docker" >> .env
   echo "ALCHEMY_STATE_PASSPHRASE=$(openssl rand -base64 32)" >> .env
   echo "ANTHROPIC_API_KEY=<key>" >> .env
   ```

3. Write `open-ship.yml` in the clone (start from `open-ship.example.yml`), and create the GitHub App as [The GitHub App on an Instance stack](../hosting.md#the-github-app-on-an-instance-stack) tells. Then check the config:

   ```sh
   bun src/cli.ts check-config --skip-sandbox
   ```

4. Deploy:

   ```sh
   bun alchemy deploy --stage prod
   ```

   The first deploy builds two images on the machine and starts the three services. It takes some minutes.

   **Done when:** the deploy ends with `Done:`, and `curl http://localhost:3000/healthz` answers `{"status":"ok"}`. The nodes connect some seconds after the deploy ends: until then, the answer is `{"status":"failing"}`.

To read the log of a service, name it by its label:

```sh
docker service logs $(docker service ls -q --filter label=alchemy::stage=prod --filter label=alchemy::id=InstanceServer)
docker service logs $(docker service ls -q --filter label=alchemy::stage=prod --filter label=alchemy::id=NodesNodes)
```

To change the Instance config, see [Change the Instance config](../hosting.md#change-the-instance-config). To read the `RIVET_*` values for `import-0.3`, see [Reach the Instance stack from your computer](../hosting.md#reach-the-instance-stack-from-your-computer): on Docker, `RIVET_ENDPOINT` is `http://localhost:6420`.

## A public URL

GitHub sends webhooks to `<public URL>/webhooks/github`. Two ways give the server a public HTTPS URL:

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

Docker swarm publishes port 3000 (the server) and port 6420 (the API of the Rivet engine) on each network interface of the machine. On a VPS, the firewall `ufw` does not filter the ports that Docker publishes. Use the firewall of your VPS provider, and let in only ports 22, 80 and 443. The API of the Rivet engine needs its admin token, but do not let it face the internet.

The public URL exposes only the server, and each path has its own guard:

- `/webhooks/github`: the Instance accepts a webhook only with a valid signature from the webhook secret of the GitHub App.
- `/setup`: it answers only while the Instance waits for a GitHub App, and only with the Setup token.
- `/healthz`: it needs no sign-in, and it answers only the status.
- Each other path: the dashboard, when the Instance config has the `dashboard` block. The dashboard needs a GitHub sign-in of a Member. With no `dashboard` block, each other path answers `not found`.

## The Steward on Docker

The image of the nodes has git and the docker CLI, and each node mounts the socket of the Docker daemon of the machine, `/var/run/docker.sock`. So the `docker` Sandbox backend starts each Steward round in a container on the same Docker as the stack (see [Sandbox](../steward/sandbox.md)). To use another socket, such as the socket of rootless Docker, set `OPEN_SHIP_DOCKER_SOCKET` in `.env` and deploy.

> [!WARNING]
> The socket gives each node root access to the machine: a node can start any container, with any folder of the machine mounted in it. The model commands run in the Sandbox containers, which do not get the socket. Do not run the stack on a machine that holds data that the Instance must not reach.

A hosted Sandbox backend also works: `sprites`, `e2b` or `remote` (see [Remote Sandboxes](../steward/remote-sandboxes.md)). The `local` backend does not run on an Instance stack (see [Docker socket](../steward/sandbox.md#docker-socket)).

## On a laptop

A laptop runs the Instance only while it is awake. Keep its sleep settings. This fits one person or a small team that tries Open Ship.

- While the laptop sleeps or is offline, GitHub cannot deliver webhooks, and it does not send a failed webhook again by itself. When the laptop is awake again, comment `@open-ship review` on a pull request that has no Review. Or redeliver the webhook from **Advanced** > **Recent Deliveries** in the settings of the GitHub App. GitHub keeps the deliveries of the past 3 days.
- A Run in progress stops while the laptop sleeps, and continues when the laptop wakes.
- When a dev server uses port 3000, set `OPEN_SHIP_PORT=3001` in `.env`, deploy, and run `tailscale funnel --bg 3001`. When port 6420 is taken, set `OPEN_SHIP_RIVET_PORT`.
- To stop the Instance, scale its services to 0. To start it, deploy again:

  ```sh
  docker service scale $(docker service ls -q --filter label=alchemy::stage=prod | sed 's/$/=0/')
  bun alchemy deploy --stage prod
  ```

When the Instance must run all the time, move it to a machine that stays on, as [Back up and restore an Instance stack](backup.md#on-docker) tells. The new machine has a new public URL: set **Webhook URL** in the settings of the GitHub App to `<new URL>/webhooks/github`.

## Remove the stack

The stage `prod` is protected, so a destroy keeps the Rivet engine and the volumes. To remove everything, deploy once with another list of protected stages, then destroy:

```sh
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy deploy --stage prod
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy destroy --stage prod
```
