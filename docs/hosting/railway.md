# Railway

The Railway template of 0.3 is retired from release 0.4.0. It deployed the Docker image of 0.3, and 0.4.0 has no image: an Instance is an Instance stack that `bun alchemy deploy` deploys. Alchemy runs Rivet nodes on Railway, but no Rivet control plane.

To move an Instance off the Railway template:

1. Deploy an Instance stack on [Rivet Cloud](rivet-cloud.md) with `OPEN_SHIP_HOST=rivet-cloud`. Rivet Cloud runs the control plane and the nodes, and the server runs on Fly. To run the nodes on Railway, see [Nodes on Railway](rivet-cloud.md#nodes-on-railway).
2. Move the Personal sign-ins and the Spend of the month from the volume of the Railway service, as [Upgrade from 0.3](upgrade-0.3.md) tells. Download the volume with the volume backups of the service.
3. In the settings of the GitHub App, set **Webhook URL** to `<new URL>/webhooks/github`. Then delete the Railway service.

Each other host also works: see [Platforms](../hosting.md#platforms).
