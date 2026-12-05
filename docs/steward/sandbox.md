# Sandbox backend

A Steward session runs model-written commands in a Sandbox. `sandbox.backend` in the Instance config selects where the Sandbox runs:

- `docker` (default): one container for each round of a Steward session, from the image of its Sandbox environment (the image needs git). `sandbox.memory` and `sandbox.cpus` set its limits. The container gets the code as a git bundle and has no Forge token. Of the Instance environment, it gets only the variables that its Sandbox environment names. The network is on unless the Sandbox environment turns it off.
- `e2b`: one E2B Sandbox for each round of a Steward session, from the E2B template of its Sandbox environment. It is for a platform with no Docker daemon, such as Fly or Kubernetes. See [E2B](remote-sandboxes.md#e2b).
- `sprites`: one Fly Sprite for each round of a Steward session. A Sprite has no image: the setup script of its Sandbox environment prepares it. It is for an Instance on Fly, which has no Docker daemon. See [Sprites](remote-sandboxes.md#sprites).
- `remote`: one Sandbox for each round of a Steward session on a Sandbox service. The Operator chooses the service, and it talks a small HTTP protocol. A Sandbox has no image: the setup script of its Sandbox environment prepares it. See [Remote Sandbox service](remote-sandboxes.md#remote-sandbox-service).
- `local`: a folder in `<data_dir>/sandboxes` on the Instance host. It does not isolate anything. Model commands run as the Instance user, so they can read the data folder, the GitHub App private key and the Instance environment. It passes the variables of the Sandbox environment, runs its setup script and ignores its image. It cannot turn the network off. Use it only for development and tests.

`serve` and `check-config` refuse the `local` backend unless the Instance config opts in:

```yaml
sandbox:
  backend: local
  allow_unsafe_local: true
```

With the opt-in, `serve` logs a warning at each start.

## Sandbox environments

A Sandbox environment is what a Sandbox starts with: an image, a setup script, environment variables and network access. The Instance config defines named environments, and a Repo config selects one by name. When the Instance config allows it, a Repo config can also define its own (see [Sandbox environment in the Repo config](#sandbox-environment-in-the-repo-config)):

```yaml
# Instance config
sandbox:
  backend: docker
  default_environment: default
  environments:
    node-private:
      image: node:22-bookworm
      # Runs in the checkout at the start of each round, before the model's first command.
      setup: |
        npm config set //registry.npmjs.org/:_authToken "$NPM_TOKEN"
        npm ci
      # Names of variables in the Instance environment. Each command in the Sandbox gets them.
      env: [NPM_TOKEN]
      # on (default) or off. off gives the container no network.
      network: on
```

```yaml
# .open-ship/config.yml
steward:
  environment: node-private
```

- Without `steward.environment`, a Repo gets `sandbox.default_environment`. Its default is `default`.
- The environment `default` always exists. The old `sandbox.image` key sets its image; without the key, the image is `node:22-bookworm`. You can also define `environments.default` yourself, but not together with `sandbox.image`.
- An environment with no `image` uses `node:22-bookworm`. On the `e2b` backend, an environment names a `template` in place of an `image` (see [E2B](remote-sandboxes.md#e2b)). On the `sprites` and `remote` backends, an environment has no image, and its setup script prepares the Sandbox (see [Sprites](remote-sandboxes.md#sprites) and [Remote Sandbox service](remote-sandboxes.md#remote-sandbox-service)).
- A variable that an environment names must be set when `serve` and `check-config` start.
- When the setup script fails, the round ends: the Steward posts a comment with the end of its output and runs no model. Files that the setup script adds, such as `node_modules`, stay out of the Steward's commits.
- The Steward keeps the end of the output of each setup script, also of a script that passes, for the Run page of the session on the dashboard (see [The workspace of a round](../steward.md#the-workspace-of-a-round)).
- Before the Steward posts or keeps the output of a setup script, it replaces the value of each variable of the Sandbox environment with `***`. It also replaces the base64 form of each value. It does not replace a value of fewer than 4 characters, or a value in another form, for example in a URL or inside a longer base64 string. This keeps a value out of a comment when a script prints it by accident, for example with `set -x` or `env`. It does not stop code that reads a value and sends it out (see the warning below).
- The Repo config check comment lists a `steward.environment` that the Instance config does not define. A Steward round on such a Repo config posts an error comment and runs no model.
- `check-config` prints each environment with the names of its variables, never their values.

**Warning:** model-written code can read every secret of a Sandbox environment and send it out. The network is on by default, and a setup script or a test can also send a value out. Give an environment only scoped, low-risk secrets, such as a read-only package registry token, and never a token that can push code or change settings. The Forge token never enters a Sandbox. It is an installation token that Open Ship makes at run time, and no environment variable holds it. The GitHub App keys, the webhook secret, the dashboard client secret, the dashboard proxy secret, the Instance token of the GitHub token broker, the sign-in key, the API key of each Credential, the remote Docker host settings, the E2B API key, the Sprites token and the remote Sandbox token also never enter a Sandbox: `serve` and `check-config` refuse an environment that names one of their variables (ADR 0005, ADR 0006, ADR 0007).

## Network off

An environment with `network: off` gets a Sandbox with no network on every backend except `local`. The network is off from the first command on, also while the setup script runs:

- `docker` runs the container with no network (`--network none`).
- `e2b` turns off the internet access of the E2B Sandbox.
- `sprites` sets a network policy on the Sprite that denies every domain (see [Sprites](remote-sandboxes.md#sprites)).
- `remote` sends the setting to the Sandbox service, and the service enforces it (see [Remote Sandbox service](remote-sandboxes.md#remote-sandbox-service)).

The Instance does not trust the start of the Sandbox alone. Every backend except `local` reads the network back from the platform: the network mode of the container from Docker, the internet access of the Sandbox from E2B, the network policy of the Sprite from Fly, and the network setting of the Sandbox from the service. The Instance reads it back at three times:

- When it makes the Sandbox of a round, before any command runs in it.
- When a round opens its Sandbox again, in a later step or after an Instance restart, before the round runs a command in it.
- In `check-config`, in the Sandbox that the check starts.

When a Sandbox does not report the network off, the Instance destroys it. The round stops before the model runs, and the Steward posts an error comment. `check-config` prints `failing` with the error.

The `local` backend cannot turn the network off. Its commands keep the network of the host. `serve` logs a warning at each start that names each environment with `network: off`, and `check-config` prints the same warning.

## The ready marker

When the Instance makes a Sandbox, it writes a ready marker last: a file that holds the name of the Sandbox environment. Read it to see which environment made a Sandbox. It is at `/.open-ship-ready` on `docker` and `e2b`, at `~/.open-ship/ready` on `sprites` and `remote`, and at `.ready` in the folder of the Sandbox on `local`.

A Sandbox with no ready marker is half-made, for example after a crash. A round does not use it: the Instance destroys it and makes a new one. When a step fails while the Instance makes a Sandbox, it destroys the Sandbox, on every backend.

## Sandbox environment in the Repo config

An Instance config can let each Repo config define the Sandbox environment of its own Steward rounds. It is off by default:

```yaml
# Instance config
sandbox:
  repo_environments: true
  # Sandbox secrets that a Repo config can name. Each value comes from the Instance environment.
  repo_secrets: [NPM_TOKEN]
```

```yaml
# .open-ship/config.yml
steward:
  sandbox:
    # Runs in the checkout at the start of each round, before the model's first command.
    setup: |
      corepack enable
      pnpm install --frozen-lockfile
    # Names of Sandbox secrets that each command gets. Never values.
    secrets: [NPM_TOKEN]
    # on (default) or off.
    network: on
```

- The Instance reads `steward.sandbox` from the Repo config on the base branch, as it reads `steward.environment`. A pull request cannot change the setup script of its own rounds.
- A round keeps the Sandbox environment that it started with, also after an Instance restart. A change to `steward.sandbox` or `steward.environment` on the base branch reaches the next round. It does not reach the round that runs. The round keeps only the names of its Sandbox secrets. After a restart, the values come from the Instance environment of now. The Instance config can lose the environment of a round, or stop allowing one of its Sandbox secrets. Then the round fails with an error comment, the session ends, and the Instance removes its Sandbox.
- A round that runs during the upgrade to this version fails once with an error comment, and the session ends. The Instance removes its Sandbox. Comment `@open-ship steward` to start a new session.
- The base branch rule does not keep a Sandbox secret from a pull request. The setup script runs in the checkout of the pull request, so its install scripts, build scripts and tests run with the Sandbox secrets. Code in a pull request can read each Sandbox secret and send it out. List in `sandbox.repo_secrets` only secrets that each pull request author may read, for example a read-only registry token.
- `steward.sandbox` uses the image or the template of the default Sandbox environment. It does not get the variables or the setup script of that environment.
- A Repo config cannot set both `steward.sandbox` and `steward.environment`.
- Each name in `steward.sandbox.secrets` must be in `sandbox.repo_secrets`. The value comes from the Instance environment variable of that name, which must be set when `serve` and `check-config` start. `sandbox.repo_secrets` cannot name an Instance secret (see the warning above).
- Without `sandbox.repo_environments: true`, `steward.sandbox` is an unknown key, and `sandbox.repo_secrets` is an error in the Instance config.
- The Repo config check comment lists the errors in `steward.sandbox`, as it lists other Repo config errors.
- When the setup script fails, the round ends, as for a Sandbox environment of the Instance config. The comment shows each Sandbox secret value as `***`. Code in a pull request can still read a Sandbox secret and send it out.
- `check-config` prints whether Repo configs can define a Sandbox environment, with the names of the Sandbox secrets, never their values.

ADR 0009 records this decision.

## Tools in the Sandbox

When no setup script runs, the model prepares the workspace itself (see [The workspace of a round](../steward.md#the-workspace-of-a-round)). It needs network access and a way to install the toolchain version that a project asks for:

- `docker` with the default image `node:22-bookworm`: commands run as root. The image has Node.js 22, npm, corepack, git, curl, python3, gcc and make. The model can install other languages with `apt-get`, or install `mise` with curl and then the version that the project asks for.
- `remote`: the Sandbox service sets the base Sandbox. On the Sandbox service of a Control plane, commands run as a user with no root access. The base has Node.js 24, npm, corepack, git, curl and python3, and no C compiler. The model installs other toolchains with `mise` in the home folder, where `~/.local/bin` is on `PATH`: for example `curl https://mise.run | sh`, then `mise use node@20`.
- `e2b` and `sprites`: the E2B template or the base Sprite sets the tools. Give a setup script that installs what the Repo needs when the base does not have it.
- `local`: the tools of the Instance host.

With `network: off`, the model cannot install anything. Give such an environment a setup script or an image that has the dependencies.

## Docker socket

The image has the docker CLI. To use the `docker` backend from the image, give the container the Docker socket of the host. The Docker host of the Instance stack does this (see [The Steward on Docker](../hosting/docker.md#the-steward-on-docker)). `compose.yaml` mounts `/var/run/docker.sock` and adds the group that owns it (`DOCKER_GID`, default 999; find it with `stat -c %g /var/run/docker.sock`). The Docker socket gives root on the host to any process that can write to it. Only the Instance process uses it: model commands run inside the Sandbox containers and do not see it. Some hosts have no Docker daemon for the Instance: Fly, the Hetzner host of the stack, and most Kubernetes clusters. They cannot start Sandbox containers themselves. On such a host, give the `docker` backend a remote Docker host, or use a hosted Sandbox backend. On Fly, the `sprites` backend uses the same Fly account (see [Sprites](remote-sandboxes.md#sprites)).
