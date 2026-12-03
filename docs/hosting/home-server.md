# Home server

This page runs the prebuilt image (see [Prebuilt image](../hosting.md#prebuilt-image)) under Docker Compose on a computer that stays on. The main example is a Mac mini with Apple Silicon, at home or in the office. A Linux computer with Docker Engine follows the same steps, and each step gives the Linux form where it differs. The image has a `linux/arm64` build, so you build nothing on the Mac. You need no copy of this repository. The data folder `/data` is a named Docker volume. The Instance config is a file next to the compose file, which the container reads but cannot change. Tailscale Funnel gives the Instance a public HTTPS URL with no domain and no change on your router. The setup page of the Instance creates the GitHub App. [Tutorial 08](../tutorials/08-home-server.md) follows these steps to a first Review.

You need:

- A Docker runtime. On macOS, use [OrbStack](https://orbstack.dev) or [Docker Desktop](https://www.docker.com/products/docker-desktop/). On Linux, use Docker Engine with the Compose plugin.
- A [Tailscale](https://tailscale.com) account, and Tailscale on the computer, signed in.
- A model API key.

1. Keep the computer on. An Instance that sleeps gets no webhooks, and a Run in progress stops until the computer wakes. On macOS, turn off sleep and turn on start after a power failure:

   ```sh
   sudo pmset -a sleep 0
   sudo pmset -a autorestart 1
   ```

   The same settings are in **System Settings** > **Energy**. They are **Prevent automatic sleeping when the display is off** and **Start up automatically after a power failure**. In the settings of OrbStack or Docker Desktop, turn on the start at login. The Docker runtime starts only after a person signs in on the Mac. To start the Instance again with no person at the Mac, set **Automatically log in as**. It is in **System Settings** > **Users & Groups**, and macOS gives it only when FileVault is off.

   On Linux, Docker Engine starts at boot when its service is on, and no person must sign in. On a laptop, keep the sleep settings and follow [On a laptop](#on-a-laptop). On a computer that stays on, turn on the service and turn off sleep:

   ```sh
   sudo systemctl enable --now docker
   sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
   ```

   Also set the firmware of the computer to power on after a power failure. Each firmware gives this setting its own name, such as **Restore on AC power loss**.

   **Done when:** `pmset -g` shows `sleep` with `0` and `autorestart` with `1`. On Linux, `systemctl is-enabled docker` prints `enabled`, and `systemctl is-enabled sleep.target` prints `masked`.

2. Make a folder for the Instance, such as `~/open-ship`, and add this `compose.yaml` to it:

   ```yaml
   # compose.yaml
   services:
     open-ship:
       image: ghcr.io/kstulgys/open-ship:0.3.11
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
   - The named volume `open-ship-data` keeps the SQLite storage, the Setup token and the GitHub App keys at `/data`. Docker makes it owned by the `node` user of the image, so you need no `chown`. The `name` line keeps the name `open-ship-data`, which [Back up and move the Instance](#back-up-and-move-the-instance) uses.
   - `:ro` mounts the Instance config read-only, and `OPEN_SHIP_CONFIG` gives its path in the container.
   - Port 3000 opens only on `127.0.0.1`. Other computers on your network cannot reach it. Tailscale Funnel forwards the public URL to it.

   Put the model API key in `.env` in the same folder. The Instance config names the variable, and holds no secrets:

   ```sh
   ANTHROPIC_API_KEY=<key>
   ```

   **Done when:** the folder has `compose.yaml`, and `.env` has the line `ANTHROPIC_API_KEY=<key>`.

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

   **Done when:** `ls -l open-ship.yml` prints one line that starts with `-`, so `open-ship.yml` is a file. `docker compose config --quiet` in the folder prints nothing. When `open-ship.yml` is missing at start, Docker makes an empty folder with that name. `docker compose config` does not find this fault.

4. Start the Instance:

   ```sh
   docker compose up -d
   ```

   **Done when:** `curl http://localhost:3000/healthz` answers `{"status":"setup"}`. The output of `docker compose logs open-ship` shows `No GitHub App is set, so Open Ship waits for setup.`

5. Give the Instance a public URL with Tailscale Funnel. Funnel forwards `https://<machine>.<tailnet>.ts.net` to port 3000 of the computer. `<machine>` is the name of the computer in Tailscale, and `<tailnet>` is the name of your tailnet. `--bg` keeps the setting after a reboot:

   ```sh
   tailscale funnel --bg 3000
   ```

   On Linux, run the command with `sudo`. When Funnel is off for your tailnet, the command prints a link to turn it on, and waits. Open the link, and select **Enable Funnel**. The command then continues. On macOS, the Tailscale app gives the `tailscale` command (see [the Tailscale CLI](https://tailscale.com/kb/1080/cli)). Cloudflare Tunnel and port forwarding on your router to a reverse proxy with HTTPS also give a public URL. For the reverse proxy, see the `caddy` service and the `Caddyfile` in step 4 of [VPS with Docker Compose](compose.md).

   **Done when:** `tailscale funnel status` names `https://<machine>.<tailnet>.ts.net`, and `curl https://<machine>.<tailnet>.ts.net/healthz` answers `{"status":"setup"}`. A new name can take some minutes before the public DNS finds it.

6. Find the setup URL in `docker compose logs open-ship`, such as `http://0.0.0.0:3000/setup?token=<token>`. Open it with the Funnel URL in place of `http://0.0.0.0:3000`: `https://<machine>.<tailnet>.ts.net/setup?token=<token>`. Create the GitHub App as in [On the Instance: the setup page](../configure.md#on-the-instance-the-setup-page). Under **Change the settings**, check that **Public URL of the Instance** is the Funnel URL.

   **Done when:** the page **GitHub App created** says `Restart (redeploy) the Instance: it then reads the app from that folder`.

7. Restart the Instance. Do not change `open-ship.yml`: the Instance reads the GitHub App from `/data/github-app/` on the volume.

   ```sh
   docker compose restart
   ```

   **Done when:** `docker compose logs --tail 5 open-ship` shows `Open Ship listening on`, and `curl https://<machine>.<tailnet>.ts.net/healthz` answers `{"status":"ok"}`.

8. Install the app on your Repos from the link on the setup page. Open Ship serves only the Repos that `repos` lists.

   **Done when:** the settings of each Repo on GitHub list the app under **GitHub Apps**.

9. Open a pull request in one of the Repos. The Review posts the `Open Ship Review` Check and its comments.

   **Done when:** the pull request has the `Open Ship Review` Check. Its title goes from `Review queued` to `Review in progress`, and then to the result, such as `No findings`.

## Change the Instance config

Edit `open-ship.yml` in the folder of the Instance, then make a new container from it:

```sh
docker compose up -d --force-recreate open-ship
```

Make a new container after each change of `open-ship.yml` or `.env`. `docker compose restart` keeps the environment of the old container. When an editor saves the file as a new file, the old container also keeps the old file. Put a new secret that the Instance config names, such as `NPM_TOKEN`, in `.env`.

**Done when:** `docker compose logs open-ship` shows `Open Ship listening on`, and `curl http://localhost:3000/healthz` answers `{"status":"ok"}`. When the Instance config is not valid, the Instance does not start. The log then shows `Invalid Instance config /config/open-ship.yml:` with each error.

## Deploy a newer version

Change the tag in `image` of `compose.yaml` to the tag on this page. Then pull the image and make a new container:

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

The computer has a Docker daemon, so the Steward can run its Sandboxes there with the `docker` Sandbox backend. You need no account with a hosted Sandbox service. The Instance starts one Sandbox for each Steward round through the Docker socket. For this, the container of the Instance needs the socket and the group that owns it.

**Warning:** each process that can write to the Docker socket can control the Docker daemon. On Linux, that gives root on the computer. On macOS, it gives root in the Linux VM of OrbStack or Docker Desktop. Through the VM, it reaches the Mac folders that the runtime shares, such as your home folder. Only the Instance process uses the socket. Model commands run in the Sandbox containers and do not see it (see [Docker socket](../steward/sandbox.md#docker-socket)).

1. Find the ID of the group that owns the socket in a container. This command prints it:

   ```sh
   docker run --rm -v /var/run/docker.sock:/var/run/docker.sock alpine stat -c %g /var/run/docker.sock
   ```

   Use the ID that the command prints. On Linux, expect the ID of the `docker` group of the computer, such as `999`. On OrbStack and Docker Desktop, `root` can own the socket in a container, so the ID can be `0`. Add the ID to `.env`:

   <!-- Not proven yet: the live run on a Mac mini confirms the group ID of the socket in a container on OrbStack and on Docker Desktop, and that a process with this group can write to the socket. A Linux computer cannot show the macOS values. -->

   ```sh
   DOCKER_GID=<group ID>
   ```

   **Done when:** `.env` has the line `DOCKER_GID=<group ID>`, with the ID that the command printed.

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
         - "${DOCKER_GID:?set DOCKER_GID in .env}"
   ```

   **Done when:** `docker compose config --quiet` prints nothing. When `.env` has no `DOCKER_GID`, the error ends with `required variable DOCKER_GID is missing a value: set DOCKER_GID in .env`.

3. Add the `sandbox` lines to `open-ship.yml`:

   ```yaml
   # open-ship.yml (part): add the sandbox lines, keep the other lines
   sandbox:
     backend: docker
   ```

   Then make a new container, as in [Change the Instance config](#change-the-instance-config):

   ```sh
   docker compose up -d --force-recreate open-ship
   ```

   **Done when:** `check-config` starts one Sandbox and runs git in it:

   ```sh
   docker compose exec open-ship node /app/src/cli.ts check-config
   ```

   The last line is `Sandbox backend docker, environment default: working, git version <version>`. The first run pulls `node:22-bookworm`, the image of the default Sandbox environment, so it can take some minutes. When the line says `failing` and `permission denied`, the group in `DOCKER_GID` cannot write to the socket. Do step 1 again, then make a new container.

[Tutorial 03](../tutorials/03-steward.md) then turns on the Steward in a Repo. A Sandbox environment on the `docker` backend names an `image` (see [Sandbox environments](../steward/sandbox.md#sandbox-environments)).

## On a laptop

A Linux laptop with Docker Engine runs the Instance with the steps above, but it does not stay on. The laptop keeps its sleep settings, and the Instance works only while the laptop is awake. This fits one person or a small team that tries Open Ship. In step 1, run only `sudo systemctl enable --now docker`. Do not mask the sleep targets, and do not change the firmware. The Funnel URL of step 5 stays the same on each network and after a reboot. So the webhook URL of the GitHub App does not change.

### While the laptop sleeps or is offline

The Funnel URL does not answer, and GitHub does not send a failed webhook again by itself. So a pull request that opens in that time gets no Review, and a Command in a comment starts nothing. When the laptop is awake again, get a missed Review back in one of these ways:

- Redeliver the webhook. In the settings of the GitHub App, open **Advanced**. Under **Recent Deliveries**, open the failed `pull_request.opened` delivery of the pull request. Select **Redeliver**, then **Yes, redeliver this payload**. The other failed deliveries, such as `push`, start no Review. When the redelivery shows `timed out`, redeliver it again. The Instance keeps the ID of each delivery that it handled, so a redelivery starts nothing twice. GitHub lets you redeliver only the deliveries of the past 3 days. For an older delivery, use `@open-ship review` or the re-run button.
- Comment `@open-ship review` on the pull request. It starts a Review of the whole pull request, and you are the Payer.
- The head commit can have the `Open Ship Review` Check, such as one with the title `Review did not finish: <error>`. Then select the re-run button of the Check. It works as `@open-ship review`.

A Run in progress stops while the laptop sleeps, and continues when the laptop wakes. After the wake, the log can show `Durable runtime report` with `other side closed`. The Run continues after it. After a reboot or a restart of the Instance, the Run continues from where it stopped. You do not need to start the Review again. While a Review of the head commit runs, a second `@open-ship review` starts nothing.

### When port 3000 is taken

A dev server on the laptop can use port 3000. Docker then cannot publish the port, and the container of the Instance does not start. `docker compose up -d` prints `Bind for 127.0.0.1:3000 failed: port is already allocated`. Change the host port in one place: the first port number of the `ports` line in `compose.yaml`. For port 3001, change `"127.0.0.1:3000:3000"` to `"127.0.0.1:3001:3000"`. The second number is the port in the container, which `port` under `server` in `open-ship.yml` sets. Do not change it. Then make a new container:

```sh
docker compose up -d
```

After the change, use the new port in place of 3000 in each of these places on this page:

- `curl http://localhost:3000/healthz` in step 4, in [Change the Instance config](#change-the-instance-config) and in [Deploy a newer version](#deploy-a-newer-version). For port 3001, run `curl http://localhost:3001/healthz`.
- `tailscale funnel --bg 3000` in step 5 and in [Stop and start the Instance](#stop-and-start-the-instance). For port 3001, run `sudo tailscale funnel --bg 3001`. When the Funnel forwards to port 3000 already, turn it off first with `sudo tailscale funnel reset`.
- Port 3000 in the notes of step 2 and in [What the public URL exposes](#what-the-public-url-exposes). The Funnel URL then reaches only the new port.

The Funnel URL and the webhook URL of the GitHub App do not change. The setup URL in the log keeps `http://0.0.0.0:3000`, the address in the container. Put the Funnel URL in its place, as step 6 tells.

### Stop and start the Instance

To keep the laptop quiet, stop the Instance and turn off the Funnel. Run these commands in the folder of the Instance:

```sh
docker compose stop
sudo tailscale funnel reset
```

`tailscale funnel reset` removes the Funnel settings of the laptop. GitHub cannot deliver webhooks while the Instance is stopped. Get the missed Reviews back as [While the laptop sleeps or is offline](#while-the-laptop-sleeps-or-is-offline) tells.

**Done when:** `docker compose ps` lists no `open-ship` container, and `tailscale funnel status` prints `No serve config`.

To start both again:

```sh
docker compose start
sudo tailscale funnel --bg 3000
```

**Done when:** `tailscale funnel status` names `https://<machine>.<tailnet>.ts.net`, and `curl https://<machine>.<tailnet>.ts.net/healthz` answers `{"status":"ok"}`.

`restart: unless-stopped` starts the Instance again after a reboot when the Docker service is on. An Instance that you stopped with `docker compose stop` stays stopped after a reboot, until `docker compose start`. `--bg` keeps the Funnel after a reboot, until `tailscale funnel reset` removes it.

<!-- Not proven yet: a reboot of a laptop. The live run of 2026-11-29 proved the suspend, the redelivery, and the stop and start commands, but not a reboot. -->

### Move to a computer that stays on

When the Instance must run all the time, move it to a computer that stays on. For a home server, see [tutorial 08](../tutorials/08-home-server.md). For a VPS, see [VPS with Docker Compose](compose.md). Follow [Back up and move the Instance](#back-up-and-move-the-instance). The new computer has a new public URL. In the settings of the GitHub App, under **General**, set **Webhook URL** to `https://<new host>/webhooks/github`. With the `dashboard` block, also set **Callback URL** to `https://<new host>/auth/callback`. Then set `public_url` under `dashboard` in `open-ship.yml` to `https://<new host>`, because the sign-in links of the Instance start with it. Make a new container, as [Change the Instance config](#change-the-instance-config) tells.

## Back up and move the Instance

The volume `open-ship-data` holds all state of the Instance. Stop the Instance before you copy the volume, as [Back up and restore the data volume](backup.md) tells. Under Compose, run these commands in the folder of the Instance:

```sh
# Back up
docker compose stop
docker run --rm -v open-ship-data:/data:ro -v "$PWD":/backup alpine tar czf /backup/open-ship-data.tgz -C /data .
docker compose start

# Restore on the new computer, in a folder with compose.yaml, .env and open-ship.yml
docker compose create
docker run --rm -v open-ship-data:/data -v "$PWD":/backup:ro alpine tar xzpf /backup/open-ship-data.tgz -C /data
docker compose up -d
```

`docker compose create` makes the volume and the container, and starts nothing. Copy `compose.yaml`, `.env` and `open-ship.yml` to the new computer with `open-ship-data.tgz`. With the `docker` Sandbox backend, do step 1 of [The Steward on a home server](#the-steward-on-a-home-server) again on the new computer. Start the new Instance only after the old one has stopped for good.
