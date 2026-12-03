# Host an Instance

## What an Instance needs

- One container of the image in this repository (`Dockerfile`). Build it yourself, or use the prebuilt image `ghcr.io/kstulgys/open-ship` after the Operator releases it with `scripts/release.sh` (see [Prebuilt image](#prebuilt-image)). It runs Bun as the `bun` user (uid 1000), which is not root.
- One persistent volume, mounted at `/data`. The Instance writes only to this folder: the SQLite storage (`state.sqlite`), the Spend ledger (`spend.sqlite`), the GitHub App keys that `setup` writes, the encrypted Subscription sign-ins (`sign-ins.enc`), the encrypted Personal sign-ins (`personal-sign-ins/`), the signing key of dashboard sessions (`dashboard/`), the device ID that some sign-in flows send (`device-id`), the Setup token (`setup-token`) until setup ends, work folders such as `checkouts/`, and the git data of the Steward (`forge-git/` and `steward/`, see [Disk space of the Steward](steward.md#disk-space-of-the-steward)). The image can run with a read-only root file system. The SQLite storage keeps the ID of each handled webhook delivery for 30 days, so that a GitHub redelivery starts nothing twice. Then the Instance deletes the ID, at boot and once a day.
- A public HTTPS URL that forwards to port 3000 in the container. GitHub sends webhooks to `<public URL>/webhooks/github`.
- The Instance config, a YAML file. The image reads it from `$OPEN_SHIP_CONFIG`, which is `/data/open-ship.yml` by default. Start from `open-ship.example.yml`. The file holds no secrets: it names the environment variables or files that hold them.
- On a platform with no file editor, put the whole Instance config in the environment variable `OPEN_SHIP_CONFIG_YAML` in place of the file. When this variable is set, `serve`, `check-config`, `login` and `personal-sign-ins` read the Instance config from it, and do not read `$OPEN_SHIP_CONFIG` or `--config`. A relative path in it, such as `data_dir: ./`, starts at the working directory, which is `/data` in the image. An invalid config in the variable gives the same errors as an invalid file. `setup` does not run while the variable is set, because it cannot write to a variable. It prints the `github` lines to add to the variable. The setup page of the Instance needs no `github` lines: after a restart, the Instance reads the GitHub App from the data folder (see [On the Instance: the setup page](configure.md#on-the-instance-the-setup-page)).
- A health check for the platform, if it has one: `GET /healthz`. It answers 200 with `{"status":"ok"}` when the SQLite storage answers a read, and 503 with `{"status":"failing"}` when it does not. While the Instance waits for setup (see [Create the GitHub App](configure.md#create-the-github-app)), it answers 200 with `{"status":"setup"}`, so that the platform does not restart the Instance. It needs no sign-in and writes no log line.
- The environment variables that the Instance config names, such as the model API keys. `open-ship.example.env` lists the ones that the example config needs.

## Run one replica only

An Instance must run as exactly one container. Do not scale it out, and do not let a deploy start the new container before the old one stops.

The reason is storage. All Run state is in pi-durable on one SQLite file, and pi-durable allows one writer for each storage (ADR 0001). Two containers on the same volume compete for the same Runs. Two containers on two copies of the volume each handle every webhook, so each pull request gets two Reviews, two Checks and two sets of comments.

The platform pages keep one replica on each platform: `replicas: 1` in Compose, one Machine with `--ha=false` on Fly, one replica on Railway, and a StatefulSet with `replicas: 1` on Kubernetes.

## Prebuilt image

The prebuilt image is on the GitHub container registry at `ghcr.io/kstulgys/open-ship`, for `linux/amd64` and `linux/arm64`. The Operator releases it with `scripts/release.sh` (see below). You can also build the image from source with the `Dockerfile` (see [Build the image from source](hosting/compose.md#build-the-image-from-source)), or release it to your own account. A release has a version tag, such as `ghcr.io/kstulgys/open-ship:0.1.0`, and moves the `latest` tag to it. Deploy a version tag, so that a restart does not change the version. The prebuilt image has no Instance config of yours. Put the Instance config on the data volume as `/data/open-ship.yml`, or in `OPEN_SHIP_CONFIG_YAML`.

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

After each release of `ghcr.io/kstulgys/open-ship`, change the version tag in four places. On Railway, change the image of the template and the line of the [Railway page](hosting/railway.md) that names it. On Fly, change `image` in the `fly.toml` of the [Fly page](hosting/fly.md). On a home server, change `image` in the `compose.yaml` of the [Home server page](hosting/home-server.md). On a VPS, change `image` of the `open-ship` service in the `compose.yaml` of the [VPS with Docker Compose page](hosting/compose.md). The tutorials test checks that the four tags are the same.

The build for a second platform needs QEMU on the computer, such as `docker run --privileged --rm tonistiigi/binfmt --install arm64` on an amd64 computer. It also needs a buildx builder for more than one platform: the Docker Desktop builder, the containerd image store, or `docker buildx create --use`. GitHub makes a new package private. To let Railway or another host pull the image with no credentials, set the package visibility to public in the package settings on GitHub.

## Platforms

- [VPS with Docker Compose](hosting/compose.md): the prebuilt image under Docker Compose on a Linux VPS, with HTTPS from Caddy in the same compose file. A short section builds the image from source.
- [Fly](hosting/fly.md): the prebuilt image on one Machine with a volume, with no Docker on your computer.
- [Home server](hosting/home-server.md): the prebuilt image under Docker Compose on a Mac mini or a Linux computer that stays on, with a public URL from Tailscale Funnel.
- [Railway](hosting/railway.md): the one-click template, or a service that you set up yourself.
- [Kubernetes](hosting/kubernetes.md): a StatefulSet with one replica.

To move an Instance to a new host, see [Back up and restore the data volume](hosting/backup.md).
