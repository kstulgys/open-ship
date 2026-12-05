# Host an Instance

From release 0.4.0, an Operator deploys an Instance as an Instance stack. The stack has a Rivet engine, a pool of nodes that run the Instance program, and an HTTP server. The server takes the webhooks, and serves the health check, the setup page and the dashboard. The file `alchemy.run.ts` in this repository defines the stack, and one command, `bun alchemy deploy`, creates or updates all of it. The stack replaces the Docker image of 0.3. To move a 0.3 Instance, see [Upgrade from 0.3](hosting/upgrade-0.3.md). [ADR 0011](adr/0011-open-ship-is-an-alchemy-program-and-its-runs-live-on-rivet.md) records why.

## What an Instance stack needs

- A computer that runs the deploy: Bun 1.4.5 or later and git, with a clone of this repository at a release tag, such as `v0.4.1`, and `bun install` done in it. The deploy keeps the state of the stack in the folder `.alchemy/` of the clone. Keep that folder: a later deploy or destroy reads it.
- An account on the host that runs the stack. Docker on one machine needs no account. See [Platforms](#platforms).
- The Instance config, a YAML file: `open-ship.yml` in the clone, or the file that `OPEN_SHIP_CONFIG` names. Start from `open-ship.example.yml`. The file holds no secrets: it names the environment variables that hold them. The deploy gives the whole file to the server and the nodes as `OPEN_SHIP_CONFIG_YAML`.
- The secrets that the Instance config names, such as `ANTHROPIC_API_KEY`, `GITHUB_APP_PRIVATE_KEY` and `GITHUB_WEBHOOK_SECRET`, in the environment of the deploy or in `.env` in the clone. The deploy copies each one to the server and the nodes. It never writes a secret to `alchemy.run.ts` or to `open-ship.yml`.
- `OPEN_SHIP_SIGN_IN_KEY` (or the variable that `sign_in_key_env` names), for the setup page and for `open-ship login`. The Instance seals the GitHub App of the setup page and the Subscription sign-ins with it. Make it once, such as with `openssl rand -base64 32`, and keep it in a secret manager.
- `ALCHEMY_STATE_PASSPHRASE`: the key that encrypts each secret in `.alchemy/`. Make it once, such as with `openssl rand -base64 32`, and keep it in a secret manager. A deploy with another passphrase cannot read the state.
- A public HTTPS URL that forwards to the server. GitHub sends webhooks to `<public URL>/webhooks/github`. On Fly, the server has `https://<app>.fly.dev`. On Docker, the server listens on port 3000 of the machine, and you give it a public URL, such as with Tailscale Funnel or Caddy.

## Deploy, plan and destroy

Run each command in the clone. `--stage` names one deployment of the stack: `prod` in the docs. Each stage has its own resources and its own state.

```sh
bun alchemy plan --stage prod      # shows what a deploy would change, and changes nothing
bun alchemy deploy --stage prod    # creates or updates the stack
bun alchemy destroy --stage prod   # removes the stack
```

`deploy` prints the plan and asks you to approve it. `--yes` approves with no question. A deploy that changes the program rolls out to the nodes. The Runs on a node that stops continue on the new nodes, so a deploy loses no Run. At the end, the deploy prints the outputs of the stack, such as `url` on Fly.

The stages `prod` and `production` are protected. A deploy, a plan or a destroy of a protected stage refuses to replace or delete the Rivet engine or its storage. So a typing error cannot delete the Runs and the Spend of the Instance. `OPEN_SHIP_PROTECTED_STAGES` changes the list. To destroy a protected stage, deploy it once with a list that does not name it, then destroy it.

The deploy reads these variables from the environment, then from `.env` in the clone. A value in the environment wins.

| Variable | Meaning |
|---|---|
| `OPEN_SHIP_HOST` | `docker` (the default), `fly`, `hetzner` or `rivet-cloud`. See [Platforms](#platforms). |
| `OPEN_SHIP_CONFIG` | The Instance config file. The default is `open-ship.yml`. |
| `OPEN_SHIP_NODES` | The number of nodes in the pool. The default is 1. |
| `OPEN_SHIP_PORT` | Docker: the port of the server on the machine. The default is 3000. |
| `OPEN_SHIP_RIVET_PORT` | Docker: the port of the API of the Rivet engine on the machine. The default is 6420. |
| `OPEN_SHIP_DOCKER_SOCKET` | Docker: the socket of the Docker daemon that each node mounts, for the `docker` Sandbox backend. The default is `/var/run/docker.sock`. |
| `OPEN_SHIP_REGION` | Fly: the region. Hetzner: the location. |
| `OPEN_SHIP_PROTECTED_STAGES` | The protected stages, separated by commas. The default is `prod,production`. |
| `ALCHEMY_STATE_PASSPHRASE` | The key of each secret in `.alchemy/`. |
| `FLY_API_TOKEN`, `HCLOUD_TOKEN`, `RIVET_CLOUD_TOKEN`, `RIVET_CLOUD_CLUSTER` | The token of the cloud, for the hosts that need one. |

To read the secrets from 1Password, list them in an env file of `op://` references and run the deploy under `op run`:

```sh
op run --env-file open-ship.op.env -- bun alchemy deploy --stage prod
```

## Change the Instance config

Edit `open-ship.yml`, or add a secret to `.env`. Check the config on your computer, then deploy:

```sh
bun src/cli.ts check-config --skip-sandbox
bun alchemy deploy --stage prod
```

`check-config` reads `open-ship.yml` and `.env`, and gives the same errors that the Instance gives at start, such as `spend_limit: must be a number of US dollars, 0 or more`. It also makes one test call for each Credential (see [Check the Instance config](configure.md#check-the-instance-config)). The deploy gives the new config and secrets to the server and the nodes, and restarts them.

**Done when:** the deploy ends with `Done:`, and `curl <public URL>/healthz` answers `{"status":"ok"}`.

## The GitHub App on an Instance stack

The nodes of the pool write to GitHub, so they need the GitHub App. There are two ways to give it to them:

- The setup page of the Instance (see [On the Instance: the setup page](configure.md#on-the-instance-the-setup-page)). Deploy with no `github.app_id` and with `OPEN_SHIP_SIGN_IN_KEY` in `.env`, then open the setup URL from the log of the server. The setup page seals the keys of the new app with the sign-in key and keeps them in the Instance aggregate on the Rivet engine. The server and every node read the app from there, and the Instance runs with it in a few seconds, with no new deploy. A later deploy keeps the app.
- The `setup` command on the computer of the deploy, then the keys in `.env`. Use it when the keys must be in your secret manager.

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

3. In `open-ship.yml`, `setup` set `github.app_id`, `github.private_key_file` and `github.webhook_secret_file`. Keep `app_id`, and replace the two `*_file` lines with the variables:

   ```yaml
   # open-ship.yml (part): keep app_id, replace the two *_file lines
   github:
     app_id: 123456
     private_key_env: GITHUB_APP_PRIVATE_KEY
     webhook_secret_env: GITHUB_WEBHOOK_SECRET
   ```

4. Deploy. `GITHUB_CLIENT_SECRET` is for the dashboard: `client_secret_env` of the `dashboard` block names it (see [Dashboard](dashboard.md)).

When the Instance config sets `github.app_id`, the Instance uses that app, and the app of the setup page stays unused.

## Reach the Instance stack from your computer

`open-ship login`, `open-ship import-0.3` and `open-ship personal-sign-ins` work on the Instance through the Rivet engine. `open-ship check-config` also reads the GitHub App of the setup page and the Subscription sign-ins there. They read four variables: `RIVET_ENDPOINT`, `RIVET_TOKEN`, `RIVET_NAMESPACE` and `RIVET_POOL`. On each host, the state of the deploy holds all four in the record of the pool `Nodes`. Read them in the clone, with the passphrase of the state in `.env`:

```sh
bun alchemy state read OpenShip/prod/Nodes --reveal | bun scripts/rivet-env.ts > rivet.env
set -a; . ./rivet.env; set +a
```

Use the stage of your deploy in place of `prod`. `RIVET_TOKEN` is the admin token of the Rivet engine: it gives full access to the Runs and the Spend of the Instance. Keep `rivet.env` out of git, and delete it after use.

`RIVET_ENDPOINT` must be an address that your computer can reach:

- Docker: `http://localhost:6420` (`OPEN_SHIP_RIVET_PORT`). Run the command on the machine of the stack, or open an SSH tunnel to that port first.
- Fly: the public URL of the Rivet engine on Fly.
- Hetzner: the address of the Rivet engine, as the record gives it.
- Rivet Cloud: the endpoint of your Rivet Cloud cluster.

## Health check

`GET /healthz` on the server answers 200 with `{"status":"ok"}` when a node of the pool answers within 5 seconds, and 503 with `{"status":"failing"}` when no node answers. While the Instance waits for a GitHub App, it answers 200 with `{"status":"setup"}`. It needs no sign-in and writes no log line. Point the monitor of your host at it.

## More than one node

`OPEN_SHIP_NODES` sets the number of nodes in the pool. Each Run lives in a Rivet Durable Object, and the Rivet engine puts each object on one node at a time, so two nodes never handle the same Run. More nodes let a busy Instance run more Reviews and Steward rounds at the same time. Change the variable and deploy.

## Platforms

- [Docker on one machine](hosting/docker.md): the Rivet engine, one node and the server as Docker swarm services on one home server, VPS or laptop. It needs no cloud account.
- [Fly](hosting/fly.md): the Rivet engine, the nodes and the server on Fly Machines, with no Docker on your computer.
- [Hetzner](hosting/hetzner.md): the Rivet engine, the nodes and the server on Hetzner Cloud servers.
- [Rivet Cloud](hosting/rivet-cloud.md): the Rivet engine and the nodes on Rivet Cloud, and the server on Fly.
- [Kubernetes, AWS and GCP](hosting/kubernetes.md): the edits that a move to one of these clouds takes. This repository does not test them.
- [Railway](hosting/railway.md): the Railway template of 0.3 is retired. The page says what replaces it.
- [Upgrade from 0.3](hosting/upgrade-0.3.md): move a 0.3 Instance to an Instance stack, with its Personal sign-ins and the Spend of the month.

To back up the state of the stack, or to move it, see [Back up and restore an Instance stack](hosting/backup.md).

## Releases

A release is a tag, such as `v0.4.1`, with release notes in `docs/releases/`. It has no image and no package: you deploy a release from its tag. To take a new release, check out its tag in the clone, run `bun install`, read its release notes, and deploy:

```sh
git fetch --tags
git checkout v0.4.1
bun install
bun alchemy deploy --stage prod
```

The maintainers release with `scripts/release.sh <version>`. It checks that `package.json` has the version and that `docs/releases/<version>.md` exists, runs `scripts/ci.sh`, then tags `v<version>`, pushes the tag and makes the GitHub release. `--no-push` runs the checks and CI only. The repository does not use GitHub Actions.
