# Fly

This page deploys the prebuilt image (see [Prebuilt image](../hosting.md#prebuilt-image)) to one Fly Machine with a volume. You need a Fly account, `flyctl` and a model API key. You do not need Docker or a copy of this repository on your computer. You keep the Instance config on your computer as `open-ship.yml`, in block style, and send it to Fly as the secret `OPEN_SHIP_CONFIG_YAML`. The setup page of the Instance creates the GitHub App.

1. Make a folder for the Instance on your computer, and add this `fly.toml` to it. Put the name of your Fly app in `app`, such as `acme-open-ship`. The name also gives the domain of the Instance, `<app>.fly.dev`:

   ```toml
   app = "<app>"
   primary_region = "ams"

   [build]
     image = "ghcr.io/kstulgys/open-ship:0.3.13"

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

   - `[build]` with `image` deploys the prebuilt image as it is, with no build. To deploy a newer version, change the tag and run `fly deploy --ha=false` again.
   - The volume at `/data` keeps the SQLite storage, the Setup token and the GitHub App keys after a restart.
   - `auto_stop_machines = "off"` keeps the Machine running. A Run continues in the background after the webhook that started it.

2. Create the Fly app and the volume, in the region of `primary_region`:

   ```sh
   fly apps create <app>
   fly volumes create open_ship_data --size 1 --region ams --yes
   ```

   **Done when:** `fly volumes list` shows `open_ship_data`.

3. Write `open-ship.yml` in the same folder, with no `github` block. The Instance then starts in setup state. Set your Repos in `repos`. The file holds no secrets: it names the environment variable of the model API key.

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

   `repo_defaults` gives each connected Repo with no `.open-ship/config.yml` a Review when a pull request opens.

4. Set the model API key and the Instance config as Fly secrets. `OPEN_SHIP_CONFIG_YAML=-` reads the value from standard input, up to 64 KiB. `--stage` keeps each secret for the first Machine and starts no deploy:

   ```sh
   fly secrets set ANTHROPIC_API_KEY=<key> --stage
   fly secrets set OPEN_SHIP_CONFIG_YAML=- --stage < open-ship.yml
   ```

   **Done when:** `fly secrets list` shows `ANTHROPIC_API_KEY` and `OPEN_SHIP_CONFIG_YAML`.

5. Deploy one Machine. `--ha=false` makes no spare Machine (see [Run one replica only](../hosting.md#run-one-replica-only)):

   ```sh
   fly deploy --ha=false
   ```

   **Done when:** `fly logs --no-tail` shows the setup URL, such as `http://0.0.0.0:3000/setup?token=<token>`.

6. Open the setup URL with the Fly domain in place of `http://0.0.0.0:3000`: `https://<app>.fly.dev/setup?token=<token>`. Create the GitHub App as in [On the Instance: the setup page](../configure.md#on-the-instance-the-setup-page). The Instance writes the app ID and the app keys to `/data/github-app/` on the volume.

   **Done when:** the page **GitHub App created** says `Restart (redeploy) the Instance: it then reads the app from that folder`.

7. Restart the Machine. Do not change `OPEN_SHIP_CONFIG_YAML`: the Instance reads the GitHub App from `/data/github-app/` on the volume.

   ```sh
   fly apps restart <app>
   ```

   **Done when:** `fly logs --no-tail` shows `Open Ship listening on`, and `curl https://<app>.fly.dev/healthz` answers `{"status":"ok"}`.

8. Install the app on your Repos from the link on the setup page. Open Ship serves only the Repos that `repos` lists.
9. Open a pull request in one of the Repos. The Review posts the `Open Ship Review` Check and its comments.

## Change the Instance config

Edit `open-ship.yml` on your computer, then send it to Fly again:

```sh
fly secrets set OPEN_SHIP_CONFIG_YAML=- < open-ship.yml
```

Fly then restarts the Machine with the new Instance config. Set a new secret that the Instance config names, such as `SPRITES_TOKEN`, with `fly secrets set <NAME>=<value>` in the same way.

**Done when:** `fly logs --no-tail` shows `Open Ship listening on`, and `curl https://<app>.fly.dev/healthz` answers `{"status":"ok"}`. When the YAML is not valid, the Instance does not start, and the log shows `Invalid Instance config OPEN_SHIP_CONFIG_YAML:`.

## The Steward on Fly

A Fly Machine has no Docker daemon, so the Steward runs its Sandboxes off the Instance host. The `sprites` backend runs each round in a Fly Sprite, with a Sprites token from the same Fly account (see [Sprites](../steward/remote-sandboxes.md#sprites)). [Tutorial 03](../tutorials/03-steward.md) turns it on. For a remote Docker host or E2B, see [Sandboxes off the Instance host](../steward/remote-sandboxes.md).

## Build from your own copy

To deploy your own copy of this repository, use the same steps with no `[build]` section in `fly.toml`, and run `fly deploy --ha=false` in the copy. Fly builds the `Dockerfile` of the copy on a remote builder, so you do not need Docker on your computer.

## When `/data` is not writable

A Fly volume can mount with root as its owner. If the log says that `/data` is not writable, set the owner once with `fly ssh console -C "chown -R 1000:1000 /data"`.

## Fly docs check

Checked on 2026-11-29:

- [`[build]` with `image`](https://docs.fly.io/reference/configuration): "there will be no build process; the image will be prepared and uploaded to Fly.io infrastructure as is".
- [`fly secrets set`](https://github.com/superfly/flyctl/blob/master/internal/command/secrets/set.go) reads a value of `-` from standard input, up to 64 KiB.
- [Secrets](https://docs.fly.io/apps/secrets): a change of a secret "involves a restart of the Machine". With `--stage`, the secret goes only to Machines that start or update later.
- [`fly deploy`](https://docs.fly.io/flyctl/deploy) builds on a remote builder by default (`--remote-only`).
