# One Instance per team, one process, pi-durable on SQLite

Open Ship runs as one Bun process per team (Node until [ADR 0010](0010-the-instance-runs-on-bun.md)), in one Docker image, with all Run state in pi-durable on one SQLite file on a volume. pi-durable allows one writer for each storage, so an Instance runs as one replica. We accept that limit because it lets the image run on any host with a disk (VPS, Fly, Railway, k8s with a persistent volume) without a database server or a workflow engine. [ADR 0011](0011-open-ship-is-an-alchemy-program-and-its-runs-live-on-rivet.md) replaces this decision: the Runs now live on Rivet, and an Instance stack can run more than one node.

## Considered Options

- Cloudflare Workers with Durable Objects: it scales past one process, but it ties Open Ship to one vendor and needs a separate sandbox product.
- GitHub Actions only: there is nothing to host, but a Steward session cannot wait across pull request events, and durable Runs give little.
- One Instance for many teams, with each developer's own Credentials: that needs user accounts, a credential vault for each user and rules for who pays. We can add it later on top of the same Run model.
