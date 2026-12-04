# Kubernetes, AWS and GCP

Alchemy can run a Rivet control plane and its pool on Kubernetes, AWS and GCP. This repository does not test these clouds. A move to one of them is not a one-line change: it takes these edits in your clone.

1. Add the Alchemy package of the cloud at the version of the other `@alchemy.run/*` packages in `package.json`: `@alchemy.run/kubernetes`, `@alchemy.run/aws` or `@alchemy.run/gcp`. Then run `bun install`.
2. In `alchemy.run.ts`, add the providers of that package to `providers`, as `Fly.providers()` is there.
3. In `src/stack/host.ts`, add a host name to `HOSTS`.
4. In `src/stack/instance-pool.ts`, add a control plane for that host name to `controlPlanes` and a pool to `pools`, from the table below. Give the control plane `image: ENGINE_IMAGE`, as the other hosts do, so that its engine has the version of `rivetkit`. The pools of Alchemy in the table do not install pi-env on the nodes, so a Steward round with a daemon Sandbox backend (`e2b`, `sprites`, `remote`) fails there. To run one, build the pool as `src/stack/node-pools.ts` builds the Fly, Hetzner and Rivet Cloud pools: install `@earendil-works/pi-env` beside `rivetkit`, and set `OPEN_SHIP_PI_ENV_PACKAGE` to its folder.
5. Add a page for the host to `HOST_PAGES` in `test/tutorials.test.ts`, and write that page under `docs/hosting/`. CI fails until each host in `HOSTS` has a page.
6. Decide where the HTTP server of the Instance runs. `alchemy.run.ts` runs it on Docker for `docker`, on Hetzner for `hetzner`, and on Fly for every other host. With no change there, the new host needs `FLY_API_TOKEN` too.

| Cloud | Control plane | Pool |
|---|---|---|
| Kubernetes | `RivetKubernetes.StatefulSetControlPlane` | `RivetKubernetes.DeploymentPool` |
| AWS | `RivetAWS.EcsControlPlane` or `RivetAWS.Ec2ControlPlane` | `RivetAWS.EcsPool` or `RivetAWS.Ec2Pool` |
| GCP | `RivetGCP.ComputeEngineControlPlane` | `RivetGCP.ComputeEnginePool` or `RivetGCP.CloudRunPool` |
| Railway (nodes only) | Rivet Cloud (see [Rivet Cloud](rivet-cloud.md#nodes-on-railway)) | `RivetRailway.ServicePool` |

Import each one from `@alchemy.run/rivet/<Cloud>`, such as `@alchemy.run/rivet/Kubernetes`. Then deploy with the new host:

```sh
OPEN_SHIP_HOST=<new host> bun alchemy deploy --stage prod
```
