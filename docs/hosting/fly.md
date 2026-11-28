# Fly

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

To deploy the prebuilt image (see [Prebuilt image](../hosting.md#prebuilt-image)) in place of a build of your copy, add `[build]` with `image = "ghcr.io/kstulgys/open-ship:<version>"` to `fly.toml`. The prebuilt image has no `open-ship.yml` of yours, so put the Instance config in a Fly secret: `fly secrets set OPEN_SHIP_CONFIG_YAML="$(cat open-ship.yml)"`. The Instance then does not read `OPEN_SHIP_CONFIG`.

A Fly volume can mount with root as its owner. If the log says that `/data` is not writable, set the owner once with `fly ssh console -C "chown -R 1000:1000 /data"`.
