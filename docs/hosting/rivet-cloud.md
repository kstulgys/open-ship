# Rivet Cloud

With `OPEN_SHIP_HOST=rivet-cloud`, Rivet Cloud runs the control plane and the pool of nodes, and the server of the Instance runs on Fly at `https://<app>.fly.dev`. Rivet runs the engines, their storage and their backups. The deploy builds the image of the nodes with the docker CLI on your computer.

## Before you start

- A Rivet Cloud cluster: `RIVET_CLOUD_TOKEN` and `RIVET_CLOUD_CLUSTER`.
- A Fly organization token in `FLY_API_TOKEN`, for the server (see [Fly](fly.md)).
- Docker on your computer, for the build of the node image.
- Bun 1.4.5 or later and git, and a clone of this repository at the release tag, with `bun install` done (see [What an Instance stack needs](../hosting.md#what-an-instance-stack-needs)).

## Deploy

1. Write `.env` in the clone:

   ```sh
   echo "OPEN_SHIP_HOST=rivet-cloud" >> .env
   echo "RIVET_CLOUD_TOKEN=<token>" >> .env
   echo "RIVET_CLOUD_CLUSTER=<cluster>" >> .env
   echo "FLY_API_TOKEN=<token>" >> .env
   echo "ALCHEMY_STATE_PASSPHRASE=$(openssl rand -base64 32)" >> .env
   echo "ANTHROPIC_API_KEY=<key>" >> .env
   ```

2. Follow steps 2 and 3 of [Fly](fly.md): deploy once with no `github` block to learn the URL, create the GitHub App, and deploy again.

   ```sh
   bun alchemy deploy --stage prod
   ```

   **Done when:** `curl https://<app>.fly.dev/healthz` answers `{"status":"ok"}`.

To change the Instance config, see [Change the Instance config](../hosting.md#change-the-instance-config). To read the `RIVET_*` values for `import-0.3`, see [Reach the Instance stack from your computer](../hosting.md#reach-the-instance-stack-from-your-computer): `RIVET_ENDPOINT` is the endpoint of your Rivet Cloud cluster.

The maintainers checked this host with a plan only, which stops at the first call to the Rivet Cloud API with a test token.

## Nodes on Railway

Rivet Cloud can take nodes from any cloud that reaches it, Railway too. Alchemy has a Railway pool, `RivetRailway.ServicePool` from `@alchemy.run/rivet/Railway`. To use it, change the `rivet-cloud` line of `pools` in `src/stack/instance-pool.ts` to that pool, and add `@alchemy.run/railway` and its token. This repository does not test that change. Railway keeps the token of the control plane and each secret of the nodes as plain service variables, which each person who can read the variables of the project can read.
