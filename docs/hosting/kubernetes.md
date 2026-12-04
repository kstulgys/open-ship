# Kubernetes, AWS and GCP

Alchemy runs a Rivet control plane and its pool on more clouds than this repository tests. Each one is one change in `src/stack/cluster.ts`: a new host name in `HOSTS` of `src/stack/host.ts`, with a control plane in `controlPlanes` and a pool in `pools`. The server of the Instance stays on Docker, Fly or Hetzner (see `alchemy.run.ts`). This repository does not test these changes.

| Cloud | Control plane | Pool |
|---|---|---|
| Kubernetes | `RivetKubernetes.StatefulSetControlPlane` | `RivetKubernetes.DeploymentPool` |
| AWS | `RivetAWS.EcsControlPlane` or `RivetAWS.Ec2ControlPlane` | `RivetAWS.EcsPool` or `RivetAWS.Ec2Pool` |
| GCP | `RivetGCP.ComputeEngineControlPlane` | `RivetGCP.ComputeEnginePool` or `RivetGCP.CloudRunPool` |
| Railway (nodes only) | Rivet Cloud (see [Rivet Cloud](rivet-cloud.md#nodes-on-railway)) | `RivetRailway.ServicePool` |

Import each one from `@alchemy.run/rivet/<Cloud>`, such as `@alchemy.run/rivet/Kubernetes`. Give the control plane `image: ENGINE_IMAGE`, as the other hosts do, so that its engine has the version of `rivetkit`. Then deploy with the new host:

```sh
OPEN_SHIP_HOST=<new host> bun alchemy deploy --stage prod
```
