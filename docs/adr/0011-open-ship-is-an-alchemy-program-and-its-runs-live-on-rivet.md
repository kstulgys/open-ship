# Open Ship is an Alchemy program, and its Runs live on Rivet

Superseded by [ADR 0012](0012-the-instance-runs-as-one-process-on-sqlite-again-and-alchemy-only-deploys-it.md) on 2026-12-05. Open Ship 0.5.0 runs as one process on SQLite again, and Alchemy only deploys it.

Open Ship is one Alchemy program, written with Effect, and Rivet Durable Objects hold its Runs. Before, an Instance was one Bun process with all Run state in pi-durable on one SQLite file ([ADR 0001](0001-one-instance-per-team-on-sqlite.md)). It ran as one replica, a deploy stopped every Run, and Open Ship Cloud needed one VM for each Customer. The durable state is an `@alchemy.run/domain` model of aggregates, policies and sagas. Each Run is a saga, an AI session, or both. A Review, a Classifier run, an Approvals evaluation and a Policy change Run are each a saga. A Steward session is an aggregate that starts a short saga for each look, round, update and end. The agents of a Run are `@alchemy.run/ai` sessions on the Pi harness. Rivet Durable Objects host the model and the agents, on a pool of one or more nodes. A Run continues on another node after a restart or a deploy. An Operator deploys an Instance stack with `bun alchemy deploy`. The stack file names where the Rivet engine and its pool run. The Instance config, the Repo config, the Policy files, the Commands and the Checks stay as they were. So do the protocols of the Token broker, the Proxy sign-in and the Remote Sandbox.

The decisions at the gate on 2026-12-03:

- Q1: Rivet holds the Runs, and the storage is a seam with more than one implementation. The seam is the host Layer of Alchemy: Rivet on a stack, memory in the tests.
- Q2: Open Ship Cloud runs its Hosted Instances on one shared Rivet pool, and each Instance has its own keys. The Token broker gives only per-installation tokens, and every master secret stays in the Control plane. The cloud repository records this in its own ADR.
- Q3: the Steward keeps its Pi harness on the Instance, outside the Sandbox. The Sandbox gets only the shell and file tools. No coding CLI runs in a Sandbox, and no model Credential goes into one.
- Q4: Alchemy is the application framework as well as the deploy tool. The recommendation was Alchemy for deploys only, and the user chose all of Alchemy.

## Considered Options

- pi-durable on SQLite with a second storage backend for the cloud. This was the recommended answer to Q1. We dropped it after Q4, because `@alchemy.run/domain` has no host that keeps its state in a local file.
- Cloudflare Workers with Durable Objects. ADR 0001 dropped them because they tie Open Ship to one vendor, and the Sandbox would need a separate product. Rivet gives the same per-key objects on Docker, Fly, Hetzner, Kubernetes, AWS, GCP and Rivet Cloud.
- Effect Cluster on Postgres. Each Instance stack then needs a Postgres server, also on a home server or a laptop.
- Alchemy for deploys only, with the hand-written Durable runtime kept. This was the recommended answer to Q4. It keeps two runtimes: the code of the old runtime, and the Rivet objects that the deploy needs.

## Consequences

- An Instance stack needs a Rivet engine, also on one machine. On Docker, the stack runs the Rivet engine, the pool and the HTTP server as containers.
- The data folder holds no Run state, Spend or session key. The Instance aggregate holds the Personal sign-ins, the device ID and the dashboard session key. One Spend month aggregate for each month holds the Spend and the Reviews of that month. One SQLite commit of a Rivet object holds at most 128 MiB. One object for all months would pass that limit. `open-ship import-0.3` imports the Personal sign-ins and the Spend of the current month from a 0.3 data folder.
- The Docker image and the Railway template of 0.3 go.
- Open Ship has no step engine. A saga activity holds each step whose result must not be lost. After a restart, the saga runs again and skips each activity that has a stored result. An agent keeps its conversation in its AI session. So an agent that a restart cut off continues in the same session.
