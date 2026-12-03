# Railway

Railway has no Docker daemon, so the Steward runs its Sandboxes on E2B (see [E2B](../steward/remote-sandboxes.md#e2b)). This guide starts from the prebuilt image (see [Prebuilt image](../hosting.md#prebuilt-image)) and needs no copy of this repository. When you release the image to your own account with `scripts/release.sh`, use `ghcr.io/<owner>/open-ship:<version>` in step 1. It goes from an empty Railway project to a first Review.

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/open-ship)

The Railway template does steps 1 to 5. It asks for `ANTHROPIC_API_KEY` and `E2B_API_KEY`, and gives the other variables the values in step 3. Before you deploy, set your Repos in `repos` of `OPEN_SHIP_CONFIG_YAML`, such as `repos: [acme/app, acme/api]`. Then continue at step 6. The template uses the image `ghcr.io/kstulgys/open-ship:0.3.12`. To deploy a newer version, change the image tag of the service.

1. Create an empty project on Railway. In it, add a service from the Docker image `ghcr.io/kstulgys/open-ship:<version>`.
2. Add a volume to the service, mounted at `/data`.
3. Set these variables on the service:
   - `OPEN_SHIP_CONFIG_YAML`: the Instance config, with no `github` block. The Instance then starts in setup state. Start from this config, and set your Repos in `repos`. It is one line of YAML in flow style, because the template form shows this variable in a one-line field, and that field drops each newline:

     ```yaml
     {data_dir: /data, server: {host: 0.0.0.0, port: 3000}, credentials: {anthropic: {type: api_key, env: ANTHROPIC_API_KEY}}, model_roles: {lens: {provider: anthropic, model: claude-haiku-4-5, credential: anthropic}}, repos: [acme/app], repo_defaults: {review: {trigger: once}}, sandbox: {backend: e2b}}
     ```

     `repo_defaults` gives each connected Repo with no `.open-ship/config.yml` a Review when a pull request opens.

   - The model API key of each Credential, here `ANTHROPIC_API_KEY`.
   - `E2B_API_KEY`: the E2B API key, for the Steward (see [E2B](../steward/remote-sandboxes.md#e2b)).
   - `RAILWAY_RUN_UID=0`. Railway mounts a volume with root as the owner, and the `node` user of the image cannot write to it. With this variable, the container runs as root on Railway.
   - `PORT=3000`. Railway sends the health check to the port in `PORT`. Without it, the health check fails and Railway stops the deployment.
4. In the service settings, set the health check path to `/healthz`, and keep one replica (see [Run one replica only](../hosting.md#run-one-replica-only)).
5. Generate a public domain for the service, with the target port 3000. Deploy the service.
6. Find the setup URL in the deploy log, such as `http://0.0.0.0:3000/setup?token=<token>`. Open it with the public domain in place of `http://0.0.0.0:3000`: `https://<service>.up.railway.app/setup?token=<token>`. Create the GitHub App as in [On the Instance: the setup page](../configure.md#on-the-instance-the-setup-page). The Instance writes the app ID and the app keys to `/data/github-app/` on the volume.

   **Done when:** the page **GitHub App created** says `Restart (redeploy) the Instance: it then reads the app from that folder`.
7. Redeploy the service. Do not change `OPEN_SHIP_CONFIG_YAML`: the Instance reads the GitHub App from `/data/github-app/` on the volume.

   **Done when:** the deploy log shows `Open Ship listening on`, and `GET /healthz` answers `{"status":"ok"}`.
8. Install the app on your Repos from the link on the setup page. Open Ship serves only the Repos that `repos` lists.
9. Open a pull request in one of the Repos. The Review posts the `Open Ship Review` Check and its comments. To use the Steward, turn it on in a Repo (see [Turn on the Steward in a Repo](../steward.md#turn-on-the-steward-in-a-repo)). Its rounds run on E2B.

## Change the Instance config after deploy

The template gives `OPEN_SHIP_CONFIG_YAML` as one line of YAML in flow style. The tutorials and the other pages show the settings of the Instance config in block style, with one key on each line. When you add block-style lines to the one-line config, the YAML is not valid. Before you add a setting, write the config in block style.

1. On Railway, open the **Variables** tab of the service, and edit `OPEN_SHIP_CONFIG_YAML`. This editor keeps line breaks. Replace the one line with the same Instance config in block style. For the config of the template, this is:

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
   repo_defaults:
     review:
       trigger: once
   sandbox:
     backend: e2b
   ```

   Keep your own values, such as each Repo in `repos`.

   **Done when:** the value of `OPEN_SHIP_CONFIG_YAML` has one key on each line, and no line starts with `{`.
2. Add the new settings. Put each one under its parent key, with the indent that its page shows. When the parent key is in the config already, such as `model_roles`, add the new lines below it, and do not write the key a second time. Deploy the change. Railway then redeploys the service.

   **Done when:** the deploy log shows `Open Ship listening on`, and `GET /healthz` answers `{"status":"ok"}`. When the YAML is not valid, the Instance does not start, and the deploy log shows `Invalid Instance config OPEN_SHIP_CONFIG_YAML:`.

Railway docs check, 2026-11-28: a redeploy of a service with a volume stops the old deployment before the new deployment starts. The [volume caveats](https://docs.railway.com/volumes/reference#caveats) say: "To prevent data corruption, we prevent multiple deployments from being active and mounted to the same service. This means that there will be a small amount of downtime when re-deploying a service that has a volume attached, even if there is a healthcheck endpoint configured." So two Instances never write to the volume at the same time. During the downtime, GitHub cannot deliver webhooks. Redeliver a failed delivery from the **Advanced** page of the GitHub App settings. The same page also says that replicas cannot be used with volumes.

A deploy from your own copy of this repository builds the `Dockerfile` and reads `railway.json`. It sets the health check path `/healthz`, one replica, and `requiredMountPath: /data`, so that Railway does not deploy the service with no volume at `/data`. Railway marks this file format (Config as Code) as deprecated: a new service cannot opt in, and Railway reads the file only until 2027-01-01. So also check the health check path and the replica count in the service settings.

To deploy a new version, change the image tag of the service. To go back to a version, set its tag again.
