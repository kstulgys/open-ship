# VPS with Docker Compose

This page runs the prebuilt image (see [Prebuilt image](../hosting.md#prebuilt-image)) under Docker Compose on a Linux VPS, with no Instance stack. To deploy an Instance stack in place of this page, see [Docker on one machine](docker.md) or [Hetzner](hetzner.md). The example host is Ubuntu 24.04 LTS at any provider, on amd64 or arm64. The image has a build for each. You need no copy of this repository, and you build nothing on the VPS. The volume `open-ship-data` keeps the data at `/data`. The Instance config is a file next to the compose file. The container reads this file but cannot change it. Caddy runs in the same compose file. It gets an HTTPS certificate for a domain that points at the VPS. The setup page of the Instance creates the GitHub App.

You need:

- A VPS with Ubuntu 24.04 LTS and a public IP address. You need SSH access as a user that can run `sudo`.
- A domain or a subdomain that you can point at the VPS. The example is `open-ship.example.com`. With no domain, leave out step 3, the `caddy` service and the `Caddyfile`. Then give the Instance a public URL with Tailscale Funnel, as [A public URL](docker.md#a-public-url) tells.
- A model API key.

1. Install Docker Engine and the Compose plugin, as [Install Docker Engine on Ubuntu](https://docs.docker.com/engine/install/ubuntu/) tells. Docker Engine starts at boot.

   **Done when:** `docker compose version` prints `Docker Compose version` and a version number.

2. Turn on the firewall. Allow SSH first, so that you keep your SSH session. Then allow HTTP and HTTPS for Caddy:

   ```sh
   sudo ufw allow OpenSSH
   sudo ufw allow 80/tcp
   sudo ufw allow 443/tcp
   sudo ufw enable
   ```

   Docker also opens ports 80 and 443 for Caddy itself. Its firewall rules skip `ufw`, so do not use `ufw` to close a port that Docker publishes. To close a port, remove it from the `ports` list of the compose file. For this reason, step 4 publishes port 3000 only on `127.0.0.1`.

   For other hardening, see the docs of your provider or the [Ubuntu Server docs](https://documentation.ubuntu.com/server/). Examples are SSH keys, a user that is not `root`, and automatic updates.

   **Done when:** `sudo ufw status` shows `Status: active`, and shows `OpenSSH`, `80/tcp` and `443/tcp` with `ALLOW`.

3. At the DNS provider of your domain, set an A record for `open-ship.example.com` to the IPv4 address of the VPS. When the VPS has an IPv6 address, also set an AAAA record to it. Do this before Caddy starts in step 6. At start, Caddy asks Let's Encrypt for the certificate. The request fails when the name does not point at the VPS.

   **Done when:** `nslookup open-ship.example.com 1.1.1.1` on your own computer shows the IP address of the VPS. A new record can take some minutes before the public DNS finds it.

4. Make a folder for the Instance, such as `~/open-ship`, and add this `compose.yaml` to it:

   ```yaml
   # compose.yaml
   services:
     open-ship:
       image: ghcr.io/kstulgys/open-ship:0.5.0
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

     caddy:
       image: caddy:2
       restart: unless-stopped
       ports:
         - "80:80"
         - "443:443"
       volumes:
         - ./Caddyfile:/etc/caddy/Caddyfile:ro
         - caddy-data:/data

   volumes:
     open-ship-data:
       name: open-ship-data
     caddy-data:
   ```

   - `image` is a version tag, so a restart does not change the version. To deploy a newer version, see [Deploy a newer version](#deploy-a-newer-version).
   - `restart: unless-stopped` starts the container again after a crash and when the VPS boots.
   - `replicas: 1` keeps one container (see [Run one replica only](../hosting.md#run-one-replica-only)).
   - The volume `open-ship-data` keeps the SQLite storage, the Setup token and the GitHub App keys at `/data`. Docker makes it owned by the `bun` user of the image, so you need no `chown`. The `name` line keeps the name `open-ship-data`. The backup commands of [With Docker Compose](backup.md#with-docker-compose) use this name.
   - `:ro` mounts the Instance config read-only, and `OPEN_SHIP_CONFIG` gives its path in the container.
   - Port 3000 opens only on `127.0.0.1`. Only Caddy and the commands on the VPS reach it.
   - The `caddy` service publishes ports 80 and 443. It gets the certificate and renews it before it expires. The volume `caddy-data` keeps the certificates. Thus a new Caddy container does not ask Let's Encrypt for a new certificate. Let's Encrypt limits how many certificates it gives for one name in a week.

   Add this `Caddyfile` to the same folder, with your domain in place of `open-ship.example.com`:

   ```caddyfile
   # Caddyfile
   open-ship.example.com {
   	reverse_proxy open-ship:3000
   }
   ```

   Caddy reaches the Instance by its service name `open-ship` on the network of the compose file. Caddy also sends each HTTP request on port 80 to HTTPS.

   Put the model API key in `.env` in the same folder. The Instance config names the variable, and holds no secrets:

   ```sh
   ANTHROPIC_API_KEY=<key>
   ```

   **Done when:** the folder has `compose.yaml` and `Caddyfile`, and `.env` has the line `ANTHROPIC_API_KEY=<key>`.

5. Write `open-ship.yml` in the same folder, with no `github` block. The Instance then starts in Setup state. Set your Repos in `repos`.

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

   `repo_defaults` gives each connected Repo with no `.open-ship/config.yml` a Review when a pull request opens. The Instance cannot write this file. So the setup page writes the GitHub App to `/data/github-app/` in the volume `open-ship-data`. The Instance reads it from there at the next start.

   **Done when:** `ls -l open-ship.yml` prints one line that starts with `-`, so `open-ship.yml` is a file. `docker compose config --quiet` in the folder prints nothing. When `open-ship.yml` is missing at start, Docker makes an empty folder with that name. `docker compose config` does not find this fault.

6. Start the Instance and Caddy:

   ```sh
   docker compose up -d
   ```

   **Done when:** `curl http://localhost:3000/healthz` answers `{"status":"setup"}`, and then `curl https://open-ship.example.com/healthz` answers `{"status":"setup"}`. The output of `docker compose logs open-ship` shows `No GitHub App is set, so Open Ship waits for setup.` When only the first `curl` answers, the fault is in Caddy, the DNS record or a firewall of your provider. `docker compose logs caddy` then shows the error of the certificate request.

7. Find the setup URL in `docker compose logs open-ship`, such as `http://0.0.0.0:3000/setup?token=<token>`. Open it with your domain in place of `http://0.0.0.0:3000`: `https://open-ship.example.com/setup?token=<token>`. Create the GitHub App as in [On the Instance: the setup page](../configure.md#on-the-instance-the-setup-page). Under **Change the settings**, check that **Public URL of the Instance** is `https://open-ship.example.com`.

   **Done when:** the page **GitHub App created** says `Restart (redeploy) the Instance: it then reads the app from that folder`.

8. Restart the Instance. Do not change `open-ship.yml`: the Instance reads the GitHub App from `/data/github-app/` in the volume `open-ship-data`.

   ```sh
   docker compose restart
   ```

   **Done when:** `docker compose logs --tail 5 open-ship` shows `Open Ship listening on`, and `curl https://open-ship.example.com/healthz` answers `{"status":"ok"}`.

9. Install the app on your Repos from the link on the setup page. Open Ship serves only the Repos that `repos` lists.

   **Done when:** the settings of each Repo on GitHub list the app under **GitHub Apps**.

10. Open a pull request in one of the Repos. The Review posts the `Open Ship Review` Check and its comments.

    **Done when:** the pull request has the `Open Ship Review` Check. Its title goes from `Review queued` to `Review in progress`, and then to the result, such as `No findings`.

## Change the Instance config

Edit `open-ship.yml` in the folder of the Instance. Then make a new `open-ship` container from it:

```sh
docker compose up -d --force-recreate open-ship
```

Make a new container after each change of `open-ship.yml` or `.env`. `docker compose restart` keeps the environment of the old container. When an editor saves the file as a new file, the old container also keeps the old file. Put a new secret that the Instance config names, such as `NPM_TOKEN`, in `.env`. The command names the service `open-ship`, so Compose does not make a new Caddy container.

**Done when:** `docker compose logs open-ship` shows `Open Ship listening on`, and `curl http://localhost:3000/healthz` answers `{"status":"ok"}`. When the Instance config is not valid, the Instance does not start. The log then shows `Invalid Instance config /config/open-ship.yml:` with each error.

## Deploy a newer version

Change the tag in `image` of the `open-ship` service to the tag on this page. Then pull the images and make new containers:

```sh
docker compose pull
docker compose up -d
```

`docker compose pull` also moves `caddy:2` to the newest Caddy 2 release. Compose stops each old container before it starts the new one. The volume `open-ship-data` keeps the data.

**Done when:** `docker compose logs open-ship` shows `Open Ship listening on`, and `curl http://localhost:3000/healthz` answers `{"status":"ok"}`.

## What the public URL exposes

Caddy makes the whole Instance public at `https://open-ship.example.com`. The name is in the public logs of HTTPS certificates. Each path has its own guard:

- `/webhooks/github`: the Instance accepts a webhook only with a valid signature from the webhook secret of the GitHub App.
- `/setup`: it answers only in Setup state, and only with the Setup token from the Instance log. After setup, it answers `not found`.
- `/healthz`: it needs no sign-in, and it answers only the status, such as `{"status":"ok"}`.
- Each other path: the dashboard, when the Instance config has the `dashboard` block. The dashboard needs a GitHub sign-in of a Member. With no `dashboard` block, each other path answers `not found`.

From the internet, only ports 80 and 443 of Caddy and port 22 of SSH answer. Port 3000 opens only on `127.0.0.1` of the VPS.

## The Steward with Docker Compose

The VPS has a Docker daemon, so the Steward can run its Sandboxes there with the `docker` Sandbox backend. You need no account with a hosted Sandbox service. The Instance starts one Sandbox for each Steward round through the Docker socket. For this, the `open-ship` container needs the socket and the group that owns it.

> [!WARNING]
> RISK: the Docker socket gives root on the host to anything that can write to it. Only the Instance process uses it. The model commands run inside the Sandbox containers and never see it (see [Docker socket](../steward/sandbox.md#docker-socket)).

1. Find the ID of the group that owns the socket in a container. This command prints it:

   ```sh
   docker run --rm -v /var/run/docker.sock:/var/run/docker.sock alpine stat -c %g /var/run/docker.sock
   ```

   On Ubuntu, expect the ID of the `docker` group of the VPS, such as `999`. Add the ID to `.env`:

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
   docker compose exec open-ship bun /app/src/cli.ts check-config
   ```

   The last line is `Sandbox backend docker, environment default: working, git version <version>`. The first run pulls `node:22-bookworm`, the image of the default Sandbox environment, so it can take some minutes. When the line says `failing` and `permission denied`, the group in `DOCKER_GID` cannot write to the socket. Do step 1 again, then make a new container.

[Tutorial 03](../tutorials/03-steward.md) then turns on the Steward in a Repo. A Sandbox environment on the `docker` backend names an `image` (see [Sandbox environments](../steward/sandbox.md#sandbox-environments)).

## Back up and move the Instance

The volume `open-ship-data` holds all state of the Instance. Back it up and move it with the commands of [With Docker Compose](backup.md#with-docker-compose). Run them in the folder of the Instance. Also copy `Caddyfile` to the new VPS. Point the DNS records at the new VPS before Caddy starts there.

## Build the image from source

The `compose.yaml` at the root of this repository builds the image from the `Dockerfile`. It keeps `/data` in the folder `./data` on the host, not in the volume `open-ship-data`. The Instance config is then at `data/open-ship.yml`. It also mounts the Docker socket for the `docker` Sandbox backend.

```sh
git clone https://github.com/kstulgys/open-ship.git && cd open-ship
mkdir data && sudo chown 1000:1000 data    # the bun user of the image is uid 1000
cp open-ship.example.env .env              # then edit .env
docker compose build
```

Write `data/open-ship.yml` as in step 5. The folder belongs to uid 1000, so write the file with `sudo`. This `compose.yaml` publishes port 3000 on all addresses of the VPS. `ufw` does not block it (see step 2). It has no `caddy` service. Put a reverse proxy with HTTPS in front of port 3000, such as the `caddy` service of step 4. Then start the Instance with `docker compose up -d`, and continue at step 7. To deploy a new version, run `git pull && docker compose up -d --build`.
