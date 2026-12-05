# The Instance runs as one process on SQLite again, and Alchemy only deploys it

Open Ship 0.5.0 goes back to the runtime of 0.3. That is one Bun process, with every Run in pi-durable on one SQLite file in the data folder. [ADR 0001](0001-one-instance-per-team-on-sqlite.md) holds again, with Bun from [ADR 0010](0010-the-instance-runs-on-bun.md). This supersedes [ADR 0011](0011-open-ship-is-an-alchemy-program-and-its-runs-live-on-rivet.md), which put the Instance program on Effect, `@alchemy.run/domain` sagas and Rivet Durable Objects in 0.4.0. `@alchemy.run/domain`, Effect, Rivet and RivetKit leave the Instance program. An Operator still deploys an Instance stack with `bun alchemy deploy`. The stack is one server or container and one volume, and Alchemy is a dev dependency of the deploy only. Open Ship Cloud keeps one VM for each Customer.

The Owner took these decisions at the gate on 2026-12-05, a few hours after the releases of 0.4.0 and 0.4.1:

- Q1: Open Ship goes back to the 0.3 runtime. An Instance serves one team, and the 0.3 runtime already kept each Run durable across a restart. The fixes of 0.4.x that also apply to the 0.3 code come forward.
- Q2: Open Ship Cloud keeps one VM for each Customer. The shared Rivet pool goes.
- Q3: `bun alchemy deploy` stays as the deploy tool.

0.4 made an Operator run a Rivet engine, a pool of nodes and an HTTP server. This was true also on a laptop or a home server. It added about 20,000 lines to the code of 0.3. It used beta frameworks (Alchemy 2.0.0-beta.88 and RivetKit 3.1.2), and open-ship loaded some of their internals by path. It also had limits that 0.3 did not have. One state save of a RivetKit object holds at most 128 MiB. So Spend had to go into one object for each month. In return, 0.4 gave a pool of more than one node and one shared pool for Open Ship Cloud. One team does not need the first, and the Owner does not want the second.

## Considered Options

- Keep 0.4: Effect, `@alchemy.run/domain` sagas and Rivet ([ADR 0011](0011-open-ship-is-an-alchemy-program-and-its-runs-live-on-rivet.md)). We released it as 0.4.0 and 0.4.1, and dropped it for the reasons above.
- Go back to the tag `v0.3.14`. We took `6e93335`, the merge of ADR 0010, because the move to Bun is part of the 0.3 runtime.
- Drop Alchemy too, and deploy with the Docker image and the host docs only. `bun alchemy deploy` gives an Operator one command for Docker, Fly and Hetzner, and the Owner chose to keep it.

## Consequences

- 0.5.0 reads a 0.3 data folder as it is: the Personal sign-ins, the Spend ledger and the Runs. `open-ship import-0.3` and the Spend month aggregates go.
- 0.5.0 does not read the data of a 0.4.x Instance stack, which is in Rivet. An Operator of a 0.4 stack deploys 0.5.0 on a new data folder. Each Member connects their Personal sign-in again.
- The Docker image `ghcr.io/kstulgys/open-ship` comes back. Docker Compose, Kubernetes and the VMs of Open Ship Cloud run it.
- A deploy restarts the one process. A Run that the restart stops continues from pi-durable after the restart, as in 0.3.
