# Host an Instance

An Instance is one Bun process with one data folder (see [ADR 0012](adr/0012-the-instance-runs-as-one-process-on-sqlite-again-and-alchemy-only-deploys-it.md)). You can run it in two ways:

- As an Instance stack. The file `alchemy.run.ts` in this repository defines the stack, and one command, `bun alchemy deploy`, creates or updates it: one container and one volume on Docker, one Fly Machine and one volume on Fly, or one Hetzner server and one volume on Hetzner. See [The Instance stack](#the-instance-stack).
- As the release image `ghcr.io/kstulgys/open-ship` on a host of your own, such as Docker Compose or Kubernetes. See [Prebuilt image](#prebuilt-image).

## What an Instance needs

- One container of the image in this repository (`Dockerfile`). The Instance stack builds it or pulls it for you. It runs Bun as the `bun` user (uid 1000), which is not root.
- One persistent volume, mounted at `/data`. The Instance writes only to this folder: the SQLite storage (`state.sqlite`), the Spend ledger (`spend.sqlite`), the GitHub App keys that `setup` writes, the encrypted Subscription sign-ins (`sign-ins.enc`), the encrypted Personal sign-ins (`personal-sign-ins/`), the signing key of dashboard sessions (`dashboard/`), the device ID that some sign-in flows send (`device-id`), the Setup token (`setup-token`) until setup ends, work folders such as `checkouts/`, and the git data of the Steward (`forge-git/` and `steward/`, see [Disk space of the Steward](steward.md#disk-space-of-the-steward)). The image can run with a read-only root file system. The SQLite storage keeps the ID of each handled webhook delivery for 30 days, so that a GitHub redelivery starts nothing twice. Then the Instance deletes the ID, at boot and once a day.
- A public HTTPS URL that forwards to port 3000 in the container. GitHub sends webhooks to `<public URL>/webhooks/github`.
- The Instance config, a YAML file. The image reads it from `$OPEN_SHIP_CONFIG`, which is `/data/open-ship.yml` by default. Start from `open-ship.example.yml`. The file holds no secrets: it names the environment variables or files that hold them.
- On a platform with no file editor, put the whole Instance config in the environment variable `OPEN_SHIP_CONFIG_YAML` in place of the file. The Instance stack does this for you. When this variable is set, `serve`, `check-config`, `login` and `personal-sign-ins` read the Instance config from it, and do not read `$OPEN_SHIP_CONFIG` or `--config`. A relative path in it, such as `data_dir: ./`, starts at the working directory, which is `/data` in the image. With no `data_dir`, the data folder is `/data/data`, on the same volume. An invalid config in the variable gives the same errors as an invalid file. `setup` does not run while the variable is set, because it cannot write to a variable. It prints the `github` lines to add to the variable. The setup page of the Instance needs no `github` lines: after a restart, the Instance reads the GitHub App from the data folder (see [On the Instance: the setup page](configure.md#on-the-instance-the-setup-page)).
- A health check for the platform, if it has one: `GET /healthz`. It answers 200 with `{"status":"ok"}` when the SQLite storage answers a read, and 503 with `{"status":"failing"}` when it does not. While the Instance waits for setup (see [Create the GitHub App](configure.md#create-the-github-app)), it answers 200 with `{"status":"setup"}`, so that the platform does not restart the Instance. It needs no sign-in and writes no log line.
- The environment variables that the Instance config names, such as the model API keys. `open-ship.example.env` lists the ones that the example config needs.

## Run one replica only

An Instance must run as exactly one container. Do not scale it out, and do not let a deploy start the new container before the old one stops.

The reason is storage. All Run state is in pi-durable on one SQLite file, and pi-durable allows one writer for each storage ([ADR 0001](adr/0001-one-instance-per-team-on-sqlite.md)). Two containers on the same volume compete for the same Runs. Two containers on two copies of the volume each handle every webhook, so each pull request gets two Reviews, two Checks and two sets of comments.

The Instance stack runs one container on Docker, one Machine on Fly and one container on a Hetzner server. The [Compose page](hosting/compose.md) sets `replicas: 1`, and the [Kubernetes page](hosting/kubernetes.md) uses a StatefulSet with `replicas: 1`.

## The Instance stack

### What the stack needs

- A computer that runs the deploy: Bun 1.4.5 or later and git, with a clone of this repository at a release tag, such as `v0.5.0`, and `bun install` done in it.
- The folder `.alchemy/` in the clone. The deploy keeps the state of the stack there, and a later deploy or destroy reads it. Keep the folder, and do not share it or commit it: its logs can hold the environment of the container, secrets included. Git ignores it.
- An account on the host that runs the stack. Docker on one machine needs no account. See [Platforms](#platforms).
- The Instance config: `open-ship.yml` in the clone, or the file that `OPEN_SHIP_CONFIG` names. The deploy gives the whole file to the container as `OPEN_SHIP_CONFIG_YAML`.
- The secrets that the Instance config names, such as `ANTHROPIC_API_KEY`, `GITHUB_APP_PRIVATE_KEY` and `GITHUB_WEBHOOK_SECRET`, in the environment of the deploy or in `.env` in the clone. The deploy copies each one to the container. It writes no secret to `alchemy.run.ts` or to `open-ship.yml`, and the state keeps each secret encrypted.
- `ALCHEMY_STATE_PASSPHRASE`: the key that encrypts each secret in `.alchemy/`. Make it once, such as with `openssl rand -base64 32`, and keep it in a secret manager. A deploy with another passphrase cannot read the state.

### Deploy, plan and destroy

Run each command in the clone. `--stage` names one deployment of the stack: `prod` in the docs. Each stage has its own resources and its own state.

```sh
bun alchemy plan --stage prod      # shows what a deploy would change, and changes nothing
bun alchemy deploy --stage prod    # creates or updates the stack
bun alchemy destroy --stage prod   # removes the stack
```

`deploy` prints the plan and asks you to approve it. `--yes` approves with no question. At the end, the deploy prints `Done:` and the outputs of the stack, such as `url`. A deploy that changes the Instance config, a secret or the image restarts the process. A Run that the restart stops continues after the restart, so a deploy loses no Run.

The stages `prod` and `production` are protected. A deploy or a destroy of a protected stage keeps the volume of the data folder, so a typing error cannot delete the Runs, the Spend and the sign-ins of the Instance. A destroy of a protected stage stops before it removes anything. `OPEN_SHIP_PROTECTED_STAGES` changes the list. The deploy writes the protection into the state of the stack, so a stage is protected only after a deploy with the stage in the list. To destroy a protected stage, deploy it once with a list that does not name it, then destroy it:

```sh
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy deploy --stage prod
OPEN_SHIP_PROTECTED_STAGES=none bun alchemy destroy --stage prod
```

The deploy reads these variables from the environment, then from `.env` in the clone. A value in the environment wins.

| Variable | Meaning |
|---|---|
| `OPEN_SHIP_HOST` | `docker` (the default), `fly` or `hetzner`. Another value stops the deploy with a message that lists the hosts. See [Platforms](#platforms). |
| `OPEN_SHIP_CONFIG` | The Instance config file. The default is `open-ship.yml`. |
| `OPEN_SHIP_PORT` | Docker: the port of the Instance on the machine. The default is 3000. |
| `OPEN_SHIP_DOMAIN` | Hetzner: the domain of the Instance. Caddy gets its HTTPS certificate. The default is `<server address with dashes>.sslip.io`. |
| `OPEN_SHIP_DOCKER_GID` | Docker: the group ID that owns the Docker socket in the container. The default is the group of `/var/run/docker.sock` on the computer of the deploy. |
| `OPEN_SHIP_REGION` | Fly: the region, `iad` by default. Hetzner: the location, `nbg1` by default. |
| `OPEN_SHIP_IMAGE` | Fly and Hetzner: the image. The default is `ghcr.io/kstulgys/open-ship:<version in package.json>`. The Docker host builds the image from the clone. |
| `OPEN_SHIP_PROTECTED_STAGES` | The protected stages, separated by commas. The default is `prod,production`. |
| `ALCHEMY_STATE_PASSPHRASE` | The key of each secret in `.alchemy/`. |
| `FLY_API_TOKEN` | Fly: an organization token. |
| `HCLOUD_TOKEN` | Hetzner: an API token of the Hetzner Cloud project. |

To read the secrets from 1Password, list them in an env file of `op://` references and run the deploy under `op run`:

```sh
op run --env-file open-ship.op.env -- bun alchemy deploy --stage prod
```

### Change the Instance config

Edit `open-ship.yml`, or add a secret to `.env`. Check the config on your computer, then deploy:

```sh
bun src/cli.ts check-config --skip-sandbox
bun alchemy deploy --stage prod
```

Bun reads `.env` for `check-config`. `check-config` gives the same errors that the Instance gives at start, such as `spend_limit: must be a number of US dollars, 0 or more`. It also makes one test call for each Credential (see [Check the Instance config](configure.md#check-the-instance-config)). The deploy gives the new config and secrets to the container, and restarts the process.

**Done when:** the deploy ends with `Done:`, and `curl <public URL>/healthz` answers `{"status":"ok"}`.

### The GitHub App on an Instance stack

There are two ways to create the GitHub App:

- The `setup` command on the computer of the deploy, then the keys in `.env`. The tutorials use this way. It needs no restart, and the keys stay in your secret manager.
- The setup page of the Instance (see [On the Instance: the setup page](configure.md#on-the-instance-the-setup-page)). Deploy with no `github` block. Find the setup URL in the log of the Instance: on Docker, run `docker logs <container>`, with the name that the deploy prints as `container`. The setup page writes the keys to the data folder on the volume. Then restart the process: on Docker, run `docker restart <container>`. On Fly, restart the Machine in the Fly dashboard. On Hetzner, use `setup`.

To use `setup`:

1. Create the app with `setup` (see [On your computer: `setup`](configure.md#on-your-computer-setup)). With no `data_dir` in `open-ship.yml`, `setup` writes the keys to `./data/github-app/` in the clone. Git ignores that folder.

   ```sh
   bun src/cli.ts setup --url <public URL> --org acme
   ```

2. Add the keys to `.env`. The private key has more than one line, so it goes in double quotes:

   ```sh
   printf 'GITHUB_APP_PRIVATE_KEY="%s"\n' "$(cat data/github-app/private-key.pem)" >> .env
   printf 'GITHUB_WEBHOOK_SECRET=%s\n' "$(cat data/github-app/webhook-secret)" >> .env
   printf 'GITHUB_CLIENT_SECRET=%s\n' "$(cat data/github-app/client-secret)" >> .env
   ```

3. In `open-ship.yml`, `setup` set `github.app_id`, `github.private_key_file` and `github.webhook_secret_file`. The key files are on your computer, and the container does not have them. Keep `app_id`, and replace the two `*_file` lines with the variables:

   ```yaml
   # open-ship.yml (part): keep app_id, replace the two *_file lines
   github:
     app_id: 123456
     private_key_env: GITHUB_APP_PRIVATE_KEY
     webhook_secret_env: GITHUB_WEBHOOK_SECRET
   ```

4. Deploy. `GITHUB_CLIENT_SECRET` is for the dashboard: `client_secret_env` of the `dashboard` block names it (see [Dashboard](dashboard.md)).

## Prebuilt image

The prebuilt image is on the GitHub container registry at `ghcr.io/kstulgys/open-ship`, for `linux/amd64` and `linux/arm64`. Each release pushes a version tag, such as `ghcr.io/kstulgys/open-ship:0.5.0`, and moves the `latest` tag to it. Deploy a version tag, so that a restart does not change the version. The Fly and Hetzner hosts of the Instance stack run the version tag of `package.json`. You can also build the image from source with the `Dockerfile` (see [Build the image from source](hosting/compose.md#build-the-image-from-source)).

The prebuilt image has no Instance config of yours. Put the Instance config on the data volume as `/data/open-ship.yml`, mount it and point `OPEN_SHIP_CONFIG` at it, or put it in `OPEN_SHIP_CONFIG_YAML`.

After each release, change the version tag in two places: `image` of the `open-ship` service in the `compose.yaml` of the [VPS with Docker Compose page](hosting/compose.md), and `image` in the StatefulSet of the [Kubernetes page](hosting/kubernetes.md). The tutorials test checks that both name the version in `package.json`.

## Releases

A release has a tag, such as `v0.5.0`, the image of the same version, and release notes in `docs/releases/`. To take a new release, read its release notes first. On an Instance stack, check out its tag in the clone, run `bun install`, and deploy:

```sh
git fetch --tags
git checkout v0.5.0
bun install
bun alchemy deploy --stage prod
```

With Docker Compose or Kubernetes, change the tag of the image, as the page of your host tells.

The maintainers release with `scripts/release.sh <version>`. The repository does not use GitHub Actions, so the script runs on their computer:

- It checks that `package.json` has the version, that `docs/releases/<version>.md` exists, that the work tree is clean, and that the `gh` token has the `write:packages` scope. When the scope is missing, it stops and tells you to run `gh auth refresh -s write:packages`.
- It runs `scripts/ci.sh`. When CI fails, it stops and pushes nothing.
- It signs in to ghcr.io with the `gh` token, builds the image for `linux/amd64` and `linux/arm64` with `docker buildx`, and pushes `ghcr.io/kstulgys/open-ship:<version>` and `:latest`. It signs out of ghcr.io when it ends. When the push fails, it tags nothing.
- Then it tags `v<version>`, pushes the tag and makes the GitHub release from the release notes.
- With `--dry-run`, it does the checks, runs CI and builds the image for both platforms. It pushes nothing and tags nothing, and a missing scope gives a warning only.

The build for a second platform needs QEMU on the computer, such as `docker run --privileged --rm tonistiigi/binfmt --install arm64` on an amd64 computer. It also needs a buildx builder for more than one platform: the Docker Desktop builder, the containerd image store, or `docker buildx create --use`.

## Platforms

- [Docker on one machine](hosting/docker.md): the Instance stack on one home server, VPS or laptop with Docker. It needs no cloud account.
- [Fly](hosting/fly.md): the Instance stack on one Fly Machine with a volume, with no Docker on your computer.
- [Hetzner](hosting/hetzner.md): the Instance stack on one Hetzner Cloud server with a volume.
- [VPS with Docker Compose](hosting/compose.md): the prebuilt image under Docker Compose on a Linux VPS, with HTTPS from Caddy in the same compose file, and no Instance stack.
- [Kubernetes](hosting/kubernetes.md): the prebuilt image in a StatefulSet with one replica.

To back up the data folder, or to move an Instance to a new host, see [Back up and restore the data folder](hosting/backup.md).
