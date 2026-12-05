# Upgrade from 0.3

Release 0.3 ran an Instance as one container of the image `ghcr.io/kstulgys/open-ship`, with all its state in one data folder. Release 0.4.0 runs it as an Instance stack (see [Host an Instance](../hosting.md)). There is no upgrade in place. You deploy a new Instance stack, and import the Personal sign-ins and the Spend of the current month from the 0.3 data folder. Then you point the GitHub App at the new Instance. The Instance config stays the same, except for the changes in [Change the Instance config for 0.4.0](#change-the-instance-config-for-040).

The import does not carry the Run history, the Findings records or the Runs that sleep or wait for an event. An open pull request gets a new Review at its next push or Command. The Spend of the earlier months stays in the 0.3 data folder, so `steward_per_pull_request` counts only the Steward Spend from the current month on.

## 1. Deploy the Instance stack

Follow the page of your host under [Platforms](../hosting.md#platforms), with these changes:

- Use your 0.3 `open-ship.yml`, changed as the next section tells.
- Keep the GitHub App of 0.3. Do not run `setup`. Put its keys in `.env` as [The GitHub App on an Instance stack](../hosting.md#the-github-app-on-an-instance-stack) tells. When the setup page of 0.3 made the app, the keys are in `github-app/` of the 0.3 data folder, and `github-app/app.json` has the app ID.
- Keep `OPEN_SHIP_SIGN_IN_KEY` of 0.3. The import opens each Personal sign-in and the Subscription sign-ins of `open-ship login` with it. When the new Instance has another sign-in key, see [The two sign-in keys](#the-two-sign-in-keys).

Do not change the webhook URL of the GitHub App yet. Until step 4, the 0.3 Instance takes the webhooks.

**Done when:** `curl <new public URL>/healthz` answers `{"status":"ok"}`.

## Change the Instance config for 0.4.0

- `github.private_key_file`, `github.webhook_secret_file` and `dashboard.client_secret_file` name files that the nodes do not have. Replace them with `private_key_env`, `webhook_secret_env` and `client_secret_env`, and put the values in `.env`.
- With no `github.app_id`, the 0.3 Instance read the GitHub App from `github-app/` of its data folder. The nodes cannot read it. Add the `github` block with `app_id` from `github-app/app.json`, and, with the `dashboard` block, `client_id` from the same file.
- `sandbox.backend`: the `docker` backend runs only on the Docker host, where each node mounts the socket of the Docker daemon (see [The Steward on Docker](docker.md#the-steward-on-docker)). On Fly, Hetzner and Rivet Cloud, use `sprites`, `e2b` or `remote`. The `local` backend does not run on an Instance stack.
- A Credential of type `subscription` reads its sign-in from the Instance aggregate. The import in step 3 moves the sign-ins of `sign-ins.enc` there, so you do not sign in again.
- `data_dir` and `server` have no effect on where the stack keeps its state.

Check the config before the deploy:

```sh
bun src/cli.ts check-config --skip-sandbox
```

## 2. Stop the 0.3 Instance and copy its data folder

Stop the 0.3 Instance, so that it records no more Spend. Then copy its data folder to the computer of the deploy, such as to `./data-0.3`. These are the commands of the 0.3 hosts:

- Docker Compose, with the data in the volume `open-ship-data`:

  ```sh
  docker compose stop
  docker run --rm -v open-ship-data:/data:ro -v "$PWD":/backup alpine tar czf /backup/data-0.3.tgz -C /data .
  mkdir data-0.3 && tar xzf data-0.3.tgz -C data-0.3
  ```

- Fly: copy the files while the Machine runs, then stop it. `fly ssh sftp get` copies one file at a time, so copy `spend.sqlite`, `state.sqlite`, `sign-ins.enc` and each file in `personal-sign-ins/`:

  ```sh
  fly ssh sftp shell
  # in the sftp shell: get /data/spend.sqlite, get /data/state.sqlite, get /data/sign-ins.enc, and get each /data/personal-sign-ins/<login>.enc
  fly scale count 0
  ```

- Railway: download the volume from the volume backups of the service, then delete the service. The Railway template is retired (see [Railway](railway.md)).
- Kubernetes: scale the StatefulSet to 0, then copy the volume.

The import reads `spend.sqlite`, `state.sqlite`, `sign-ins.enc` and `personal-sign-ins/`.

## 3. Import

Read the `RIVET_*` values of the new stack, as [Reach the Instance stack from your computer](../hosting.md#reach-the-instance-stack-from-your-computer) tells. Then run the import in the clone, with the Instance config and `OPEN_SHIP_SIGN_IN_KEY` of 0.3:

```sh
bun alchemy state read OpenShip/prod/Nodes --reveal | bun scripts/rivet-env.ts > rivet.env
set -a; . ./rivet.env; set +a
bun src/cli.ts import-0.3 ./data-0.3
```

`import-0.3` opens each Personal sign-in and `sign-ins.enc` with the sign-in key before it writes anything. When one does not open, it exits with code 1 and imports nothing. When the Instance config has no sign-in key, it imports the Spend and says that the Personal sign-ins are not imported. It imports `sign-ins.enc` only when the Instance has no Subscription sign-ins yet, so a sign-in from `login` on the new Instance stays. A second run imports nothing again, so a run that stopped part way can run again.

**Done when:** `import-0.3` prints what it imported, and `bun src/cli.ts personal-sign-ins list` lists the Personal sign-ins of 0.3. Delete `rivet.env`.

### The two sign-in keys

The import uses two sign-in keys. The key of the 0.3 Instance opens the sealed sign-ins of the data folder. The key of the new Instance seals them again, so that the new Instance can open them. These variables give the two keys:

| Key | Variable |
| --- | --- |
| The sign-in key of the 0.3 Instance | `OPEN_SHIP_0_3_SIGN_IN_KEY`. Without `--instance`, when it is not set, the import uses the sign-in key of the new Instance. With `--instance`, it must be set. |
| The sign-in key of the new Instance | The variable that `sign_in_key_env` of the Instance config names (default `OPEN_SHIP_SIGN_IN_KEY`). With `--instance`, always `OPEN_SHIP_SIGN_IN_KEY`. |

When you keep `OPEN_SHIP_SIGN_IN_KEY` of 0.3, do not set `OPEN_SHIP_0_3_SIGN_IN_KEY`. The import then writes the sealed sign-ins as they are. The command never prints a key.

### Import into one Instance of a shared Instance stack

An Instance stack that serves many Instances, such as Open Ship Cloud, gives each Instance an Instance id and its own sign-in key. To import into one of them, give its Instance id with `--instance`. The command then reads no Instance config. Give the `RIVET_*` values of that stack, the sign-in key of the Instance in `OPEN_SHIP_SIGN_IN_KEY`, and the sign-in key of 0.3 in `OPEN_SHIP_0_3_SIGN_IN_KEY`:

```sh
bun src/cli.ts import-0.3 ./data-0.3 --instance <Instance id>
```

The import writes to the Durable Objects whose keys start with that Instance id. Without `OPEN_SHIP_SIGN_IN_KEY` or `OPEN_SHIP_0_3_SIGN_IN_KEY`, the command exits with code 1 and imports nothing.

## 4. Point the GitHub App at the new Instance

In the settings of the GitHub App, under **General**, set **Webhook URL** to `<new public URL>/webhooks/github`. With the `dashboard` block, also set **Callback URL** to `<new public URL>/auth/callback`, and `public_url` under `dashboard` in `open-ship.yml` to the new URL, then deploy. When the new Instance has the public URL of the 0.3 Instance, move the URL in place of these changes.

**Done when:** a new pull request in a Repo of `repos` gets the `Open Ship Review` Check from the new Instance. Keep the 0.3 data folder until you no longer need the Spend of the earlier months.
