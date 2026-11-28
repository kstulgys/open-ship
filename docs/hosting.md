# Host an Instance

## What an Instance needs

- One container of the image in this repository (`Dockerfile`). Build it yourself, or use the prebuilt image `ghcr.io/kstulgys/open-ship` after the Operator releases it with `scripts/release.sh` (see [Prebuilt image](#prebuilt-image)). It runs Node 22 as the non-root user `node` (uid 1000).
- One persistent volume, mounted at `/data`. The Instance writes only to this folder: the SQLite storage (`state.sqlite`), the Spend ledger (`spend.sqlite`), the GitHub App keys that `setup` writes, the encrypted Subscription sign-ins (`sign-ins.enc`), the encrypted Personal sign-ins (`personal-sign-ins/`), the Setup token (`setup-token`) until setup ends, and work folders such as `checkouts/`. The image can run with a read-only root file system. The SQLite storage keeps the ID of each handled webhook delivery for 30 days, so that a GitHub redelivery starts nothing twice. Then the Instance deletes the ID, at boot and once a day.
- A public HTTPS URL that forwards to port 3000 in the container. GitHub sends webhooks to `<public URL>/webhooks/github`.
- The Instance config, a YAML file. The image reads it from `$OPEN_SHIP_CONFIG`, which is `/data/open-ship.yml` by default. Start from `open-ship.example.yml`. The file holds no secrets: it names the environment variables or files that hold them.
- On a platform with no file editor, put the whole Instance config in the environment variable `OPEN_SHIP_CONFIG_YAML` in place of the file. When this variable is set, `serve`, `check-config`, `login` and `personal-sign-ins` read the Instance config from it, and do not read `$OPEN_SHIP_CONFIG` or `--config`. A relative path in it, such as `data_dir: ./`, starts at the working directory, which is `/data` in the image. An invalid config in the variable gives the same errors as an invalid file. `setup` does not run while the variable is set, because it cannot write to a variable. It prints the `github` lines to add to the variable.
- A health check for the platform, if it has one: `GET /healthz`. It answers 200 with `{"status":"ok"}` when the SQLite storage answers a read, and 503 with `{"status":"failing"}` when it does not. While the Instance waits for setup (see [Create the GitHub App](configure.md#create-the-github-app)), it answers 200 with `{"status":"setup"}`, so that the platform does not restart the Instance. It needs no sign-in and writes no log line.
- The environment variables that the Instance config names, such as the model API keys. `open-ship.example.env` lists the ones that the example config needs.

## Run one replica only

An Instance must run as exactly one container. Do not scale it out, and do not let a deploy start the new container before the old one stops.

The reason is storage. All Run state is in pi-durable on one SQLite file, and pi-durable allows one writer for each storage (ADR 0001). Two containers on the same volume compete for the same Runs. Two containers on two copies of the volume each handle every webhook, so each pull request gets two Reviews, two Checks and two sets of comments.

The settings below keep one replica on each platform: `replicas: 1` in Compose, one Machine with `--ha=false` on Fly, one replica on Railway, and a StatefulSet with `replicas: 1` on Kubernetes.

## Prebuilt image

The prebuilt image is on the GitHub container registry at `ghcr.io/kstulgys/open-ship`, for `linux/amd64` and `linux/arm64`. The Operator releases it with `scripts/release.sh` (see below). You can also build the image from source with the `Dockerfile` (see [VPS with Docker Compose](#vps-with-docker-compose)), or release it to your own account. A release has a version tag, such as `ghcr.io/kstulgys/open-ship:0.1.0`, and moves the `latest` tag to it. Deploy a version tag, so that a restart does not change the version. The prebuilt image has no Instance config of yours. Put the Instance config on the data volume as `/data/open-ship.yml`, or in `OPEN_SHIP_CONFIG_YAML`.

To release an image to your own account or organization, run `scripts/release.sh` on your computer. The repository does not use GitHub Actions. First sign in to ghcr.io with a token that has the `write:packages` scope:

```sh
gh auth refresh -s write:packages
gh auth token | docker login ghcr.io -u <github user> --password-stdin
scripts/release.sh <owner> <version>              # CI, build, push
scripts/release.sh --no-push <owner> <version>    # CI and build only, no push
```

- The script runs `scripts/ci.sh` first. When CI fails, it stops and pushes nothing.
- Then it builds the image for `linux/amd64` and `linux/arm64` with `docker buildx`, and pushes `ghcr.io/<owner>/open-ship:<version>` and `ghcr.io/<owner>/open-ship:latest`. It writes `<owner>` in lowercase, because ghcr.io takes only lowercase names.
- With `--no-push`, it runs CI and builds for both platforms, and pushes nothing.
- With no owner or no version, it prints the usage line and does nothing.

The build for a second platform needs QEMU on the computer, such as `docker run --privileged --rm tonistiigi/binfmt --install arm64` on an amd64 computer. It also needs a buildx builder for more than one platform: the Docker Desktop builder, the containerd image store, or `docker buildx create --use`. GitHub makes a new package private. To let Railway or another host pull the image with no credentials, set the package visibility to public in the package settings on GitHub.

## VPS with Docker Compose

`compose.yaml` runs one Instance with the data folder `./data` on the host.

1. Clone this repository on the VPS and build the image:

   ```sh
   git clone https://github.com/kstulgys/open-ship.git && cd open-ship
   docker compose build
   ```

2. Make the data folder, owned by uid 1000 (the `node` user in the image):

   ```sh
   mkdir data && sudo chown 1000:1000 data
   ```

3. Put the model API keys in `.env`:

   ```sh
   cp open-ship.example.env .env    # then edit .env
   ```

4. Create the GitHub App. Open an SSH tunnel for port 3000 from your computer, then run this on the VPS and open `http://localhost:3000` in your browser:

   ```sh
   docker compose run --rm -p 3000:3000 open-ship setup --url https://open-ship.example.com --host 0.0.0.0 --org acme
   ```

   `setup` creates `data/open-ship.yml` from the example. Edit it: set the Model roles, the Credentials and `repos:`.

5. Start the Instance:

   ```sh
   docker compose up -d
   docker compose logs -f open-ship    # "Open Ship listening on http://0.0.0.0:3000"
   ```

6. Put a reverse proxy with HTTPS (Caddy, nginx, Traefik) in front of port 3000, at the URL that you gave to `setup`.

To deploy a new version, run `git pull && docker compose up -d --build`. Compose stops the old container before it starts the new one.

## Fly

On Fly, keep the Instance config in your own copy of this repository as `open-ship.yml`. The image build copies it to `/app/open-ship.yml`. Use `private_key_env` and `webhook_secret_env` for the GitHub App keys, and store the keys as Fly secrets.

1. Create the GitHub App on your own computer with Docker. A named volume keeps the keys until you copy them:

   ```sh
   docker build -t open-ship .
   docker run --rm -p 3000:3000 -v open-ship-setup:/data open-ship setup --url https://<app>.fly.dev --host 0.0.0.0 --org acme
   ```

   Copy `github.app_id` from the output into `open-ship.yml`.

2. Add `fly.toml`:

   ```toml
   app = "<app>"
   primary_region = "ams"

   [env]
     OPEN_SHIP_CONFIG = "/app/open-ship.yml"

   [[mounts]]
     source = "open_ship_data"
     destination = "/data"

   [http_service]
     internal_port = 3000
     force_https = true
     auto_stop_machines = "off"
     auto_start_machines = false
     min_machines_running = 1
   ```

   Keep the Machine running (`auto_stop_machines = "off"`): a Run continues in the background after the webhook that started it.

3. Create the volume, set the secrets and deploy one Machine:

   ```sh
   fly volumes create open_ship_data --size 1
   fly secrets set ANTHROPIC_API_KEY=<key> \
     GITHUB_APP_PRIVATE_KEY="$(docker run --rm -v open-ship-setup:/data --entrypoint cat open-ship /data/github-app/private-key.pem)" \
     GITHUB_WEBHOOK_SECRET="$(docker run --rm -v open-ship-setup:/data --entrypoint cat open-ship /data/github-app/webhook-secret)"
   fly deploy --ha=false
   docker volume rm open-ship-setup
   ```

To deploy the prebuilt image (see [Prebuilt image](#prebuilt-image)) in place of a build of your copy, add `[build]` with `image = "ghcr.io/kstulgys/open-ship:<version>"` to `fly.toml`. The prebuilt image has no `open-ship.yml` of yours, so put the Instance config in a Fly secret: `fly secrets set OPEN_SHIP_CONFIG_YAML="$(cat open-ship.yml)"`. The Instance then does not read `OPEN_SHIP_CONFIG`.

A Fly volume can mount with root as its owner. If the log says that `/data` is not writable, set the owner once with `fly ssh console -C "chown -R 1000:1000 /data"`.

## Railway

Railway has no Docker daemon, so the Steward runs its Sandboxes on E2B (see [E2B](steward.md#e2b)). This guide starts from the prebuilt image (see [Prebuilt image](#prebuilt-image)) and needs no copy of this repository. When you release the image to your own account with `scripts/release.sh`, use `ghcr.io/<owner>/open-ship:<version>` in step 1. It goes from an empty Railway project to a first Review.

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/open-ship)

The Railway template does steps 1 to 5. It asks for `ANTHROPIC_API_KEY` and `E2B_API_KEY`, and gives the other variables the values in step 3. Before you deploy, set your Repos in `repos` of `OPEN_SHIP_CONFIG_YAML`. Then continue at step 6. The template uses the image `ghcr.io/kstulgys/open-ship:0.1.1`. To deploy a newer version, change the image tag of the service.

1. Create an empty project on Railway. In it, add a service from the Docker image `ghcr.io/kstulgys/open-ship:<version>`.
2. Add a volume to the service, mounted at `/data`.
3. Set these variables on the service:
   - `OPEN_SHIP_CONFIG_YAML`: the Instance config, with no `github` block. The Instance then starts in setup state. Start from this config, and set your Repos in `repos`:

     ```yaml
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
     # Each connected Repo with no .open-ship/config.yml gets this Repo config.
     repo_defaults:
       review:
         trigger: once
     sandbox:
       backend: e2b
     ```

   - The model API key of each Credential, here `ANTHROPIC_API_KEY`.
   - `E2B_API_KEY`: the E2B API key, for the Steward (see [E2B](steward.md#e2b)).
   - `RAILWAY_RUN_UID=0`. Railway mounts a volume with root as the owner, and the `node` user of the image cannot write to it. With this variable, the container runs as root on Railway.
   - `PORT=3000`. Railway sends the health check to the port in `PORT`. Without it, the health check fails and Railway stops the deployment.
4. In the service settings, set the health check path to `/healthz`, and keep one replica (see [Run one replica only](#run-one-replica-only)).
5. Generate a public domain for the service, with the target port 3000. Deploy the service.
6. Find the setup URL in the deploy log, such as `http://0.0.0.0:3000/setup?token=<token>`. Open it with the public domain in place of `http://0.0.0.0:3000`: `https://<service>.up.railway.app/setup?token=<token>`. Create the GitHub App as in [On the Instance: the setup page](configure.md#on-the-instance-the-setup-page). The app keys go to `/data/github-app/` on the volume. The page shows the `github` lines, because the Instance cannot write to `OPEN_SHIP_CONFIG_YAML`.
7. Add the `github` lines to `OPEN_SHIP_CONFIG_YAML`, and deploy again. The Instance starts with the GitHub App. `GET /healthz` now answers `{"status":"ok"}`.
8. Install the app on your Repos from the link on the setup page. Open Ship serves only the Repos that `repos` lists.
9. Open a pull request in one of the Repos. The Review posts the `Open Ship Review` Check and its comments. To use the Steward, turn it on in a Repo (see [Turn on the Steward in a Repo](steward.md#turn-on-the-steward-in-a-repo)). Its rounds run on E2B.

Railway docs check, 2026-11-28: a redeploy of a service with a volume stops the old deployment before the new deployment starts. The [volume caveats](https://docs.railway.com/volumes/reference#caveats) say: "To prevent data corruption, we prevent multiple deployments from being active and mounted to the same service. This means that there will be a small amount of downtime when re-deploying a service that has a volume attached, even if there is a healthcheck endpoint configured." So two Instances never write to the volume at the same time. During the downtime, GitHub cannot deliver webhooks. Redeliver a failed delivery from the **Advanced** page of the GitHub App settings. The same page also says that replicas cannot be used with volumes.

A deploy from your own copy of this repository builds the `Dockerfile` and reads `railway.json`. It sets the health check path `/healthz`, one replica, and `requiredMountPath: /data`, so that Railway does not deploy the service with no volume at `/data`. Railway marks this file format (Config as Code) as deprecated: a new service cannot opt in, and Railway reads the file only until 2027-01-01. So also check the health check path and the replica count in the service settings.

To deploy a new version, change the image tag of the service. To go back to a version, set its tag again.

## Kubernetes

Run one Pod with a persistent volume: a StatefulSet with `replicas: 1`. A StatefulSet stops the old Pod before it starts the new one, so two Instances never write to the volume at the same time. Put the Instance config in a ConfigMap and the keys in a Secret. Create the GitHub App as in Fly step 1. Use the prebuilt image `ghcr.io/kstulgys/open-ship:<version>` (see [Prebuilt image](#prebuilt-image)), or an image that you build and push to your own registry.

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: open-ship
spec:
  replicas: 1 # One replica only. See "Run one replica only".
  serviceName: open-ship
  selector:
    matchLabels: { app: open-ship }
  template:
    metadata:
      labels: { app: open-ship }
    spec:
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        fsGroup: 1000
      containers:
        - name: open-ship
          image: ghcr.io/kstulgys/open-ship:<version> # or <registry>/open-ship:<tag> from your own build
          ports: [{ containerPort: 3000 }]
          env:
            - { name: OPEN_SHIP_CONFIG, value: /config/open-ship.yml }
          envFrom:
            - secretRef: { name: open-ship } # ANTHROPIC_API_KEY, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET
          securityContext:
            readOnlyRootFilesystem: true
            allowPrivilegeEscalation: false
          volumeMounts:
            - { name: data, mountPath: /data }
            - { name: config, mountPath: /config, readOnly: true }
      volumes:
        - name: config
          configMap: { name: open-ship } # key: open-ship.yml
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: [ReadWriteOnce]
        resources:
          requests: { storage: 1Gi }
```

Add a Service for port 3000 and an Ingress with TLS at the public URL.

## Back up and restore the data volume

The data volume holds all state of the Instance: the Runs, the GitHub App keys that `setup` wrote, the encrypted Subscription sign-ins, the encrypted Personal sign-ins and, until setup ends, the Setup token. A copy of the volume moves the Instance to a new host. On the new host, the Runs that were in progress when the Instance stopped continue from where they stopped.

Stop the Instance before you copy the volume. A copy of a running SQLite file can be inconsistent. On the new host, mount the copy at any path and set `data_dir` to it. A Run keeps the paths of its files relative to the data folder, so a Review in progress continues.

With a Docker volume (the local CI script `scripts/ci.sh` runs these steps in `test/image/smoke.sh`):

```sh
# Back up
docker stop open-ship
docker run --rm -v open-ship-data:/data:ro -v "$PWD":/backup alpine tar czf /backup/open-ship-data.tgz -C /data .

# Restore on the new host
docker volume create open-ship-data
docker run --rm -v open-ship-data:/data -v "$PWD":/backup:ro alpine tar xzpf /backup/open-ship-data.tgz -C /data
docker run -d --name open-ship -p 3000:3000 --env-file .env -v open-ship-data:/data open-ship
```

With Docker Compose and the `./data` folder:

```sh
# Back up
docker compose stop
sudo tar czf open-ship-data.tgz -C data .
docker compose start

# Restore on the new host, in a clone of this repository
mkdir data && sudo tar xzpf open-ship-data.tgz -C data && sudo chown -R 1000:1000 data
docker compose up -d
```

On Fly, use volume snapshots (`fly volumes snapshots create <volume id>`, then `fly volumes create open_ship_data --snapshot-id <snapshot id>`). On Railway, use the volume backups of the service. On Kubernetes, scale the StatefulSet to 0, then copy the volume or take a VolumeSnapshot.

Start the restored Instance only after the old one has stopped for good, and move the public URL to the new host. Two Instances that run at the same time on copies of the volume both answer each webhook.
