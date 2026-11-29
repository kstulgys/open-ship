# Sandbox backend

A Steward session runs model-written commands in a Sandbox. `sandbox.backend` in the Instance config selects where the Sandbox runs:

- `docker` (default): one container for each round of a Steward session, from the image of its Sandbox environment (the image needs git). `sandbox.memory` and `sandbox.cpus` set its limits. The container gets the code as a git bundle and has no Forge token. Of the Instance environment, it gets only the variables that its Sandbox environment names. The network is on unless the Sandbox environment turns it off.
- `e2b`: one E2B Sandbox for each round of a Steward session, from the E2B template of its Sandbox environment. It is for a platform with no Docker daemon, such as Railway. See [E2B](remote-sandboxes.md#e2b).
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

A Sandbox environment is what a Sandbox starts with: an image, a setup script, environment variables and network access. The Instance config defines named environments, and a Repo config selects one by name:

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
- The Repo config check comment lists a `steward.environment` that the Instance config does not define. A Steward round on such a Repo config posts an error comment and runs no model.
- `check-config` prints each environment with the names of its variables, never their values.

**Warning:** model-written code can read every secret of a Sandbox environment and send it out. The network is on by default, and a setup script or a test can also send a value out. Give an environment only scoped, low-risk secrets, such as a read-only package registry token, and never a token that can push code or change settings. The Forge token never enters a Sandbox. It is an installation token that Open Ship makes at run time, and no environment variable holds it. The GitHub App keys, the webhook secret, the dashboard client secret, the sign-in key, the API key of each Credential, the remote Docker host settings, the E2B API key, the Sprites token and the remote Sandbox token also never enter a Sandbox: `serve` and `check-config` refuse an environment that names one of their variables (ADR 0005, ADR 0006, ADR 0007).

## Docker socket

The image has the docker CLI. To use the `docker` backend from the image, give the container the Docker socket of the host. `compose.yaml` mounts `/var/run/docker.sock` and adds the group that owns it (`DOCKER_GID`, default 999; find it with `stat -c %g /var/run/docker.sock`). The Docker socket gives root on the host to any process that can write to it. Only the Instance process uses it: model commands run inside the Sandbox containers and do not see it. Hosts with no Docker daemon (Fly, Railway, most Kubernetes clusters) cannot start Sandbox containers themselves. On such a host, give the `docker` backend a remote Docker host, or use a hosted Sandbox backend. On Fly, the `sprites` backend uses the same Fly account (see [Sprites](remote-sandboxes.md#sprites)).
