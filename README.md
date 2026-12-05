# Open Ship

Open Ship is a self-hosted service that reviews, fixes and approves pull requests on your team's GitHub repos. It runs on your own host, and your team's own model Credentials pay for the model calls. One running deployment is an Instance, and one Instance serves one team.

It has three Agents:

- Review reads each pull request and posts its Findings as review comments and as the `Open Ship Review` Check.
- Steward keeps a pull request green and mergeable. It fixes failing checks, merge conflicts and Important Findings in a Sandbox, answers review comments, and pushes the commits.
- Approvals reads the Policy in `.open-ship/approvals.yml` and approves a pull request when the Policy allows it. It posts the `Open Ship Approvals` Check.

## Deploy

An Instance is one Docker image (`ghcr.io/kstulgys/open-ship`) with one data volume at `/data`. It runs on any host that has Docker and a persistent disk. Run exactly one replica: two containers handle each webhook twice.

Start with [tutorial 01](docs/tutorials/01-first-review.md). It deploys the prebuilt image to one Fly Machine with `flyctl`, and ends on a Review of a pull request. It needs a Fly account, an Anthropic API key and a GitHub organization.

To run the Instance on a computer that you already have, such as a Mac mini, follow [tutorial 08](docs/tutorials/08-home-server.md). It runs the prebuilt image with Docker Compose, and Tailscale Funnel gives the Instance a public URL. It needs Docker, a Tailscale account, an Anthropic API key and a GitHub organization.

To run the Instance on a Linux VPS, follow [tutorial 09](docs/tutorials/09-vps.md). It runs the prebuilt image with Docker Compose, and Caddy gets an HTTPS certificate for your domain. It needs an Ubuntu VPS, a domain, an Anthropic API key and a GitHub organization.

To try the Instance on a Linux laptop, follow [tutorial 10](docs/tutorials/10-laptop.md). It runs the same compose file as tutorial 08, and the Instance works while the laptop is awake. It needs Docker Engine, a Tailscale account, an Anthropic API key and a GitHub organization.

The Railway template is another way:

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/open-ship)

Before you deploy, set your Repos in `repos` of `OPEN_SHIP_CONFIG_YAML`. After the deploy, open the setup URL from the deploy log to create the GitHub App, and then redeploy the service. [Railway](docs/hosting/railway.md) gives each step.

For Kubernetes and the other hosts, see [Host an Instance](docs/hosting.md).

## Docs

- [Tutorials](docs/tutorials.md): step by step from a goal to a result, starting with a first Review on a pull request.
- [Host an Instance](docs/hosting.md): what an Instance needs, the prebuilt image, each platform, backup and restore.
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
