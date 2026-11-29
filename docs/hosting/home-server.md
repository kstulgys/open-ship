# Home server

This page runs the prebuilt image (see [Prebuilt image](../hosting.md#prebuilt-image)) under Docker Compose on a computer that stays on, such as a Mac mini at home or in the office. The main example is a Mac mini with Apple Silicon. A Linux computer with Docker Engine follows the same steps, and each step gives the Linux form where it differs. The image has a `linux/arm64` build, so you build nothing on the Mac, and you need no copy of this repository. The data folder `/data` is a named Docker volume. The Instance config is a file next to the compose file, which the container reads but cannot change. Tailscale Funnel gives the Instance a public HTTPS URL with no domain and no change on your router. The setup page of the Instance creates the GitHub App. [Tutorial 08](../tutorials/08-home-server.md) follows these steps to a first Review.

You need:

- A Docker runtime. On macOS, use [OrbStack](https://orbstack.dev) or [Docker Desktop](https://www.docker.com/products/docker-desktop/). On Linux, use Docker Engine with the Compose plugin.
- A [Tailscale](https://tailscale.com) account, and Tailscale on the computer, signed in.
- A model API key.

1. Keep the computer on. An Instance that sleeps gets no webhooks, and a Run in progress stops until the computer wakes. On macOS, turn off sleep and turn on start after a power failure:

   ```sh
   sudo pmset -a sleep 0
   sudo pmset -a autorestart 1
   ```

   The same settings are in **System Settings** > **Energy**: **Prevent automatic sleeping when the display is off** and **Start up automatically after a power failure**. In the settings of OrbStack or Docker Desktop, turn on the start at login. The Docker runtime starts only after a person signs in on the Mac. To let the Instance start again with no person at the Mac, set **Automatically log in as** in **System Settings** > **Users & Groups**. macOS gives this setting only when FileVault is off.

   On Linux, Docker Engine starts at boot when its service is on, and no person must sign in. Turn off sleep, and set the firmware of the computer to power on after a power failure (its name differs, such as **Restore on AC power loss**):

   ```sh
   sudo systemctl enable --now docker
   sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
   ```

   **Done when:** `pmset -g` shows `sleep` with `0` and `autorestart` with `1`. On Linux, `systemctl is-enabled docker` prints `enabled`.

2. Make a folder for the Instance, such as `~/open-ship`, and add this `compose.yaml` to it:

   ```yaml
   # compose.yaml
   services:
     open-ship:
       image: ghcr.io/kstulgys/open-ship:0.2.0
       restart: unless-stopped
       ports:
         - "127.0.0.1:3000:3000"
       env_file: .env
       environment:
         OPEN_SHIP_CONFIG: /config/open-ship.yml
       volumes:
         - open-ship-data:/data
         - ./open-ship.yml:/config/open-ship.yml:ro
       read_only: true
       deploy:
         replicas: 1

   volumes:
     open-ship-data:
       name: open-ship-data
   ```

   - `image` is a version tag, so a restart does not change the version. To deploy a newer version, see [Deploy a newer version](#deploy-a-newer-version).
   - `restart: unless-stopped` starts the container again after a crash and when the Docker runtime starts.
   - `replicas: 1` keeps one container (see [Run one replica only](../hosting.md#run-one-replica-only)).
   - The named volume `open-ship-data` keeps the SQLite storage, the Setup token and the GitHub App keys at `/data`. Docker makes it owned by the `node` user of the image, so you need no `chown`. The `name` line keeps the name `open-ship-data`, which [Back up and restore the data volume](backup.md) uses.
   - `:ro` mounts the Instance config read-only, and `OPEN_SHIP_CONFIG` gives its path in the container.
   - Port 3000 opens only on `127.0.0.1`. Other computers on your network cannot reach it. Tailscale Funnel forwards the public URL to it.

   Put the model API key in `.env` in the same folder. The Instance config names the variable, and holds no secrets:

   ```sh
   ANTHROPIC_API_KEY=<key>
   ```

3. Write `open-ship.yml` in the same folder, with no `github` block. The Instance then starts in Setup state. Set your Repos in `repos`.

   ```yaml
   # open-ship.yml
   data_dir: /data
   server:
     host: 0.0.0.0
     port: 3000
   credentials:
     anthropic:
       type: api_key
       env: ANTHROPIC_API_KEY
   model_roles:
     lens:
       provider: anthropic
       model: claude-haiku-4-5
       credential: anthropic
   repos:
     - acme/app
   repo_defaults:
     review:
       trigger: once
   ```

   `repo_defaults` gives each connected Repo with no `.open-ship/config.yml` a Review when a pull request opens. The Instance cannot write this file, so the setup page writes the GitHub App to `/data/github-app/` on the volume. The Instance reads it from there at the next start.

   **Done when:** `docker compose config --quiet` in the folder prints nothing.

4. Start the Instance:

   ```sh
   docker compose up -d
   ```

   **Done when:** `docker compose logs open-ship` shows `No GitHub App is set, so Open Ship waits for setup.`, and `curl http://localhost:3000/healthz` answers `{"status":"setup"}`.

5. Give the Instance a public URL with Tailscale Funnel. Funnel forwards `https://<machine>.<tailnet>.ts.net` to port 3000 of the computer. `<machine>` is the name of the computer in Tailscale, and `<tailnet>` is the name of your tailnet. `--bg` keeps the setting after a reboot:

   ```sh
   tailscale funnel --bg 3000
   ```

   On Linux, run the command with `sudo`. When Funnel is off for your tailnet, the command prints a link to turn it on. Open the link, then run the command again. On macOS, the Tailscale app gives the `tailscale` command (see [the Tailscale CLI](https://tailscale.com/kb/1080/cli)). Cloudflare Tunnel, or port forwarding on your router to a reverse proxy with HTTPS (see step 6 of [VPS with Docker Compose](compose.md)), also gives a public URL.

   **Done when:** `tailscale funnel status` names `https://<machine>.<tailnet>.ts.net`, and `curl https://<machine>.<tailnet>.ts.net/healthz` answers `{"status":"setup"}`. A new name can take some minutes before the public DNS finds it.

6. Find the setup URL in `docker compose logs open-ship`, such as `http://0.0.0.0:3000/setup?token=<token>`. Open it with the Funnel URL in place of `http://0.0.0.0:3000`: `https://<machine>.<tailnet>.ts.net/setup?token=<token>`. Create the GitHub App as in [On the Instance: the setup page](../configure.md#on-the-instance-the-setup-page). Under **Change the settings**, check that **Public URL of the Instance** is the Funnel URL.

   **Done when:** the page **GitHub App created** says `Restart (redeploy) the Instance: it then reads the app from that folder`.

7. Restart the Instance. Do not change `open-ship.yml`: the Instance reads the GitHub App from `/data/github-app/` on the volume.

   ```sh
   docker compose restart
   ```

   **Done when:** `docker compose logs --tail 5 open-ship` shows `Open Ship listening on`, and `curl https://<machine>.<tailnet>.ts.net/healthz` answers `{"status":"ok"}`.

8. Install the app on your Repos from the link on the setup page. Open Ship serves only the Repos that `repos` lists.
9. Open a pull request in one of the Repos. The Review posts the `Open Ship Review` Check and its comments.

## Change the Instance config

Edit `open-ship.yml` in the folder of the Instance, then make a new container from it:

```sh
docker compose up -d --force-recreate
```

Make a new container after each change of `open-ship.yml` or `.env`. `docker compose restart` keeps the environment of the old container. When an editor saves the file as a new file, the old container also keeps the old file. Put a new secret that the Instance config names, such as `NPM_TOKEN`, in `.env`.

**Done when:** `docker compose logs open-ship` shows `Open Ship listening on`, and `curl http://localhost:3000/healthz` answers `{"status":"ok"}`. When the Instance config is not valid, the Instance does not start, and the log shows `Invalid Instance config /config/open-ship.yml:` with each error.

## Deploy a newer version

Change the tag in `image` of `compose.yaml` to the tag on this page, then pull the image and make a new container:

```sh
docker compose pull
docker compose up -d
```

Compose stops the old container before it starts the new one. The volume keeps the data.

**Done when:** `docker compose logs open-ship` shows `Open Ship listening on`, and `curl http://localhost:3000/healthz` answers `{"status":"ok"}`.

## What the public URL exposes

Funnel makes the whole Instance public, and the name `<machine>.<tailnet>.ts.net` is in the public logs of HTTPS certificates. Each path has its own guard:

- `/webhooks/github`: the Instance accepts a webhook only with a valid signature from the webhook secret of the GitHub App.
- `/setup`: it answers only in Setup state, and only with the Setup token from the Instance log. After setup, it answers `not found`.
- `/healthz`: it needs no sign-in, and it answers only the status, such as `{"status":"ok"}`.
- Each other path: the dashboard, when the Instance config has the `dashboard` block. The dashboard needs a GitHub sign-in of a Member. With no `dashboard` block, each other path answers `not found`.

The Funnel URL reaches only port 3000 of the computer. It does not reach the other ports of the computer, or the other computers on your network.

## The Steward on a home server

The computer has a Docker daemon, so the Steward can run its Sandboxes there with the `docker` Sandbox backend. You need no account with a hosted Sandbox service. The Instance starts one container for each Steward round through the Docker socket, so the container of the Instance needs the socket and the group that owns it.

**Warning:** each process that can write to the Docker socket can control the Docker daemon. On Linux, that gives root on the computer. On macOS, it gives root in the Linux VM of OrbStack or Docker Desktop, and through the VM, the folders of the Mac that the runtime shares with it, such as your home folder. Only the Instance process uses the socket. Model commands run in the Sandbox containers and do not see it (see [Docker socket](../steward/sandbox.md#docker-socket)).

1. Find the ID of the group that owns the socket in a container:

   ```sh
   docker run --rm -v /var/run/docker.sock:/var/run/docker.sock alpine stat -c %g /var/run/docker.sock
   ```

   On Linux, the ID is that of the `docker` group of the computer, such as `999`. On OrbStack and Docker Desktop, the socket in a container is often owned by `root`, and the ID is `0`. Add the ID to `.env`:

   <!-- Not proven yet: the live run on a Mac mini confirms the group ID of the socket in a container on OrbStack and on Docker Desktop, and that a process with this group can write to the socket. A Linux computer cannot show the macOS values. -->

   ```sh
   DOCKER_GID=<group ID>
   ```

2. Add the socket and the group to the `open-ship` service in `compose.yaml`:

   ```yaml
   # compose.yaml (part): add the socket line and group_add, keep the other lines
   services:
     open-ship:
       volumes:
         - open-ship-data:/data
         - ./open-ship.yml:/config/open-ship.yml:ro
         - /var/run/docker.sock:/var/run/docker.sock
       group_add:
         - "${DOCKER_GID}"
   ```

3. Add the `sandbox` lines to `open-ship.yml`:

   ```yaml
   # open-ship.yml (part): add the sandbox lines, keep the other lines
   sandbox:
     backend: docker
   ```

   Then make a new container, as in [Change the Instance config](#change-the-instance-config):

   ```sh
   docker compose up -d --force-recreate
   ```

   **Done when:** `check-config` starts one Sandbox and runs git in it:

   ```sh
   docker compose exec open-ship node /app/src/cli.ts check-config
   ```

   The last line is `Sandbox backend docker, environment default: working, git version <version>`. The first run pulls `node:22-bookworm`, the image of the default Sandbox environment, so it can take some minutes. When the line says `failing` and `permission denied`, the group in `DOCKER_GID` cannot write to the socket. Do step 1 again, then make a new container.

[Tutorial 03](../tutorials/03-steward.md) then turns on the Steward in a Repo. A Sandbox environment on the `docker` backend names an `image` (see [Sandbox environments](../steward/sandbox.md#sandbox-environments)).

## Back up and move the Instance

The volume `open-ship-data` holds all state of the Instance. To copy it, or to move the Instance to a new computer, see [Back up and restore the data volume](backup.md). Use `docker compose stop` in place of `docker stop open-ship`, and copy `compose.yaml`, `.env` and `open-ship.yml` with the volume.
