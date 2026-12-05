# Open Ship

Open Ship is a self-hosted service that reviews, fixes and approves pull requests on your team's GitHub repos. It runs on your own hosts, and your team's own model Credentials pay for the model calls. One Instance serves one team.

It has three Agents:

- Review reads each pull request and posts its Findings as review comments and as the `Open Ship Review` Check.
- Steward keeps a pull request green and mergeable. It fixes failing checks, merge conflicts and Important Findings in a Sandbox, answers review comments, and pushes the commits.
- Approvals reads the Policy in `.open-ship/approvals.yml` and approves a pull request when the Policy allows it. It posts the `Open Ship Approvals` Check.

## Deploy

An Instance runs as an Instance stack of three parts: a Rivet engine, a pool of nodes and an HTTP server. The nodes run the Instance program, and the server takes the webhooks and serves the dashboard. You deploy the stack from a clone of this repository with one command, `bun alchemy deploy`. It runs on Docker on one machine, on Fly, on Hetzner or on Rivet Cloud. The stack keeps each Run in the Rivet engine, so a deploy or a node restart loses no Run.

Start with [tutorial 01](docs/tutorials/01-first-review.md). It deploys the Instance stack to Fly, and ends on a Review of a pull request. It needs Bun, a Fly account, an Anthropic API key and a GitHub organization.

To run the Instance on a computer that you already have, such as a Mac mini, follow [tutorial 08](docs/tutorials/08-home-server.md). It runs the stack on Docker on that computer, and Tailscale Funnel gives the Instance a public URL. It needs Docker, Bun, a Tailscale account, an Anthropic API key and a GitHub organization.

To run the Instance on a Linux VPS, follow [tutorial 09](docs/tutorials/09-vps.md). It runs the stack on Docker on the VPS, and Caddy gets an HTTPS certificate for your domain. It needs an Ubuntu VPS, a domain, an Anthropic API key and a GitHub organization.

To try the Instance on a Linux laptop, follow [tutorial 10](docs/tutorials/10-laptop.md). It runs the stack on Docker on the laptop, and the Instance works while the laptop is awake. It needs Docker Engine, Bun, a Tailscale account, an Anthropic API key and a GitHub organization.

For the other hosts, and for the upgrade from 0.3, see [Host an Instance](docs/hosting.md). The Railway template of 0.3 is retired: [Railway](docs/hosting/railway.md) says what replaces it.

## Docs

- [Tutorials](docs/tutorials.md): step by step from a goal to a result, starting with a first Review on a pull request.
- [Host an Instance](docs/hosting.md): the Instance stack, each host, backup and restore, and the upgrade from 0.3.
- [Configure an Instance](docs/configure.md): create the GitHub App, check the Instance config, turn an Agent off.
- [Credentials and Spend](docs/credentials.md): API keys, Subscription sign-ins, Personal sign-ins, Spend limits.
- [Review](docs/review.md): the Repo config, Review instructions, earlier Findings.
- [Approvals](docs/approvals.md): Policies, Rules, Classifiers, Commands, merge queues.
- [Steward](docs/steward.md): when a Steward session starts, Steward instructions, Sandbox backends.
- [Dashboard](docs/dashboard.md): pull requests, AI spend, Reviews and live views, and GitHub sign-in.
- [Development](docs/development.md): run the tests and CI on your machine, the dashboard fixture pages, and the contract tests.

[GLOSSARY.md](GLOSSARY.md) defines the terms. [docs/adr/](docs/adr/) records the design decisions.

## License

MIT
