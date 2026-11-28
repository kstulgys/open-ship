# Steward

## Turn on the Steward in a Repo

The Steward keeps a pull request green and mergeable. It fixes failing checks, resolves merge conflicts, fixes Important Findings and answers review comments in a Sandbox, and pushes new commits to the head branch. One Steward session runs for each pull request. Between events it sleeps and makes no model calls.

`steward.mode` in the Repo config sets when a session starts:

- `off` (default): never. A person who asks gets one comment that says the Steward is off.
- `manual`: when a person with write access adds the `open-ship-steward` label or comments `@open-ship steward` (or its alias `@open-ship watch`).
- `on`: as `manual`, and also when a pull request opens, reopens or is marked ready for review. A push to an open pull request with no session also starts one, so pull requests that were open before you set the mode get a session at their next push. A push starts a session at most once on each pull request, and never on a pull request where a person stopped a session with `@open-ship stop` or by removing the label.
- `on-drafts`: as `on`, and also on draft pull requests.

`steward.authors.include` and `steward.authors.exclude` limit the sessions that `on` and `on-drafts` start by themselves. An author can opt one pull request out: with `<!-- open-ship-steward-disable -->` in the pull request description, `on` and `on-drafts` start no session on it. The label and the Command still start one. In a Repo with no Repo config file and no Default Repo config, the label and the Command still start a session. With `agents.steward: off` in the Instance config, no session starts in any Repo (see [Turn an Agent off](configure.md#turn-an-agent-off)).

A session wakes on a failing check, a push, a Command, a push to the base branch, a review comment, a Review with an Important Finding, and an Approvals Check that a custom Classifier holds. It works on each item once:

- A failing check of the head commit: it fixes the cause when it is in code that the pull request touches.
- A merge conflict with the base branch: it merges the base branch into the head branch, resolves the conflicts and pushes the merge commit. It refuses to push a file that still has a conflict marker.
- An open Important Finding of Open Ship's Review: it pushes a fix, and the next Review resolves the thread. An Important Finding that is only in the Review body ("Findings outside the diff") counts too. Nit and Pre-existing Findings do not wake it.
- A custom Classifier whose answer holds the Approvals Check in enforce mode (see [Custom Classifiers](approvals.md#custom-classifiers)): it pushes a change when a commit can change the answer, for example a missing test.
- A review comment from a person with write access: for a small, specific change, it pushes the change and replies in the thread. For a large or design change, it replies and pushes nothing. Review comments from users without write access do not wake it.
- A review comment or the text of a review from a bot that `steward.bots` lists: it pushes a fix when one fits, and it never replies in the bot's thread. Comments from other bots do not wake it. A person's reply in a thread that such a bot started reaches the session as an instruction, so the Steward does not reply in that thread either.

`steward.bots` lists bot logins without the `[bot]` suffix, for example for a lint bot and a security bot:

```yaml
steward:
  mode: manual
  bots: [lintbot, securitybot]
```

A listed bot can steer what the session pushes, so list only bots that you trust.

`steward.update_branch` in the Repo config sets when the Steward merges the base branch into the head branch:

- `conflict` (default): only to resolve a merge conflict, as above.
- `behind`: also when the head branch is behind the base branch with no conflict. The Steward merges the base branch in and pushes the merge commit with a push comment. This needs no model call. It merges each base branch commit in at most once, so it pushes at most one merge for each push to the base branch. When git finds a conflict in the merge, a round resolves it as above.
- `never`: the Steward never merges the base branch in. For a merge conflict, it posts one comment that asks for the branch to be updated, and pushes nothing. It posts again only when a new head commit also conflicts.

A GitHub App made before the Steward handled merge conflicts must also subscribe to the `push` event (app settings, Permissions & events), so that a push to a base branch reaches the session.

The Steward can run a failed GitHub Actions job again when the log shows a flaky failure, such as a timeout or a network error. It calls the Instance tool `rerun_failed_job` with the check name, and the Instance runs the failed job again with the app token. The Sandbox gets no token. The Instance runs each job again at most once for each head commit, and refuses a check that GitHub Actions did not run. When the job fails again, the next round looks at the failure, and it cannot run the job again. A GitHub App made before this feature must also get the `actions` write permission (app settings, Permissions & events, Repository permissions, Actions: Read and write). After you save the change, accept the new permission on each installation. Without it, GitHub refuses the re-run and the round reads the error.

People with write access can steer it:

- `@open-ship <instruction>`: the next round does what the comment asks, for example `@open-ship rename the helper to parseConfig`. On a pull request with no running session, Open Ship replies that no session took the instruction and says how to start one.
- `@open-ship stop`, or removing the `open-ship-steward` label: the session ends at once. A push that the session tries after this is refused. `@open-ship steward stop`, `@open-ship unwatch` and `@open-ship watch stop` are aliases of `@open-ship stop`.

`@open-ship steward` gets the eyes reaction when Open Ship starts the session or the session runs already. An instruction and `@open-ship stop` get the eyes reaction when a running session takes them. Each gets the confused reaction when the Steward is off, and an instruction or `stop` also gets it when no session runs. `@open-ship steward` also gets it when a Spend limit stops the start, and when the Steward refuses the pull request. The Steward refuses a closed pull request and a fork. It also refuses a pull request that a bot opened, or whose author has no write access.

Two labels show the session on the pull request:

- `open-ship-steward`: Open Ship adds it when a session starts, by the Repo config, the label or a Command, and removes it when the session ends.
- `open-ship-steward-working`: Open Ship adds it when a round starts and removes it when the round ends, also after an error. Do not push to the head branch while it is on.

GitHub makes each label in the Repo the first time Open Ship adds it. Open Ship's own label changes do not start or end a session. When GitHub refuses a label change, Open Ship writes a log line and the session goes on.

When the Instance Spend limit or the Repo `spend_limits.steward` limit for the month stops a round, or stops a round before it starts, the session is Paused. It does not end:

- It posts one comment that names the limit and says what wakes it, removes the `open-ship-steward-working` label and keeps the `open-ship-steward` label.
- A push, a comment, a Command or a failing check wakes it. When the limit allows Spend again, for example in the next month or after a person raises the limit, it works on the failing checks, conflicts, Findings, review comments and instructions that it holds. When the limit still holds, it sleeps again and posts no new comment.
- `@open-ship stop` and removing the label end a Paused session at once, and it ends after 7 days with no activity, as a session that waits.

A later pause, after a round ran, posts a new comment.

A session also ends when the pull request closes, after 7 days with no activity, at the Steward Spend limit of the pull request (`spend_limits.steward_per_pull_request`, see [Spend limits](credentials.md#spend-limits)), and when a round fails with an error. It posts a comment that says why, except on a closed pull request. After an error, the comment gives the error message, and the session removes its Sandbox. Comment `@open-ship steward` to start a new session.

### Steward instructions

The Steward follows `.open-ship/steward.md`, `AGENTS.md` and `CLAUDE.md` from the base branch, in that order. Write in `.open-ship/steward.md` the rules that only the Steward needs, for example how to write commit messages or which tests to run before a push. The Review does not read this file. Open Ship reads these files only at the root of the Repo, and at most 20,000 characters from each file. A pull request that changes one of these files does not change how the Steward works on it. `.open-ship/steward.md` is a protected file (see [Protected files](approvals.md#protected-files)).

## Sandbox backend

A Steward session runs model-written commands in a Sandbox. `sandbox.backend` in the Instance config selects where the Sandbox runs:

- `docker` (default): one container for each round of a Steward session, from the image of its Sandbox environment (the image needs git). `sandbox.memory` and `sandbox.cpus` set its limits. The container gets the code as a git bundle and has no Forge token. Of the Instance environment, it gets only the variables that its Sandbox environment names. The network is on unless the Sandbox environment turns it off.
- `e2b`: one E2B Sandbox for each round of a Steward session, from the E2B template of its Sandbox environment. It is for a platform with no Docker daemon, such as Railway. See [E2B](#e2b).
- `local`: a folder in `<data_dir>/sandboxes` on the Instance host. It does not isolate anything. Model commands run as the Instance user, so they can read the data folder, the GitHub App private key and the Instance environment. It passes the variables of the Sandbox environment, runs its setup script and ignores its image. It cannot turn the network off. Use it only for development and tests.

`serve` and `check-config` refuse the `local` backend unless the Instance config opts in:

```yaml
sandbox:
  backend: local
  allow_unsafe_local: true
```

With the opt-in, `serve` logs a warning at each start.

### Sandbox environments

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
- An environment with no `image` uses `node:22-bookworm`. On the `e2b` backend, an environment names a `template` in place of an `image` (see [E2B](#e2b)).
- A variable that an environment names must be set when `serve` and `check-config` start.
- When the setup script fails, the round ends: the Steward posts a comment with the end of its output and runs no model. Files that the setup script adds, such as `node_modules`, stay out of the Steward's commits.
- The Repo config check comment lists a `steward.environment` that the Instance config does not define. A Steward round on such a Repo config posts an error comment and runs no model.
- `check-config` prints each environment with the names of its variables, never their values.

**Warning:** model-written code can read every secret of a Sandbox environment and send it out. The network is on by default, and a setup script or a test can also send a value out. Give an environment only scoped, low-risk secrets, such as a read-only package registry token, and never a token that can push code or change settings. The Forge token never enters a Sandbox. It is an installation token that Open Ship makes at run time, and no environment variable holds it. The GitHub App keys, the webhook secret, the dashboard client secret, the sign-in key, the API key of each Credential, the remote Docker host settings and the E2B API key also never enter a Sandbox: `serve` and `check-config` refuse an environment that names one of their variables (ADR 0005, ADR 0006).

### Docker socket

The image has the docker CLI. To use the `docker` backend from the image, give the container the Docker socket of the host. `compose.yaml` mounts `/var/run/docker.sock` and adds the group that owns it (`DOCKER_GID`, default 999; find it with `stat -c %g /var/run/docker.sock`). The Docker socket gives root on the host to any process that can write to it. Only the Instance process uses it: model commands run inside the Sandbox containers and do not see it. Hosts with no Docker daemon (Fly, Railway, most Kubernetes clusters) cannot start Sandbox containers themselves. On such a host, give the `docker` backend a remote Docker host.

### Remote Docker host

The `docker` backend can use a Docker daemon on another host, such as a VM with Docker, when the Instance runs on a platform with no Docker daemon (see [ADR 0006](adr/0006-sandboxes-off-the-instance-host.md)). Set `sandbox.docker_host` to an `ssh://` or a `tcp://` URL:

```yaml
sandbox:
  backend: docker
  # The docker CLI connects with ssh and runs "docker system dial-stdio" on the host.
  docker_host: ssh://deploy@docker.example.com
  # The private key of that user, with mode 0600. Without it, ssh uses its default keys.
  docker_ssh_key_file: /data/docker-ssh-key
```

```yaml
sandbox:
  backend: docker
  # TLS is required.
  docker_host: tcp://docker.example.com:2376
  # A folder with the TLS client files of the daemon: ca.pem, cert.pem and key.pem.
  docker_cert_dir: /data/docker-certs
```

- A relative path is relative to the Instance config file. A `unix://` URL also works, for a Docker socket at another path.
- `serve` and `check-config` refuse a `tcp://` host without `docker_cert_dir`, `docker_cert_dir` with a host that is not `tcp://`, `docker_ssh_key_file` with a host that is not `ssh://`, and these keys with the `local` or `e2b` backend.
- Only the Instance's own docker commands get these settings. For them, the Instance sets `DOCKER_HOST`, and for `tcp://` also `DOCKER_TLS_VERIFY` and `DOCKER_CERT_PATH`. Without `docker_host`, those commands get the Docker variables of the Instance environment, as before.
- The TLS files and the SSH key never enter a Sandbox. The backend sends the code into the container with `docker cp` and uses no bind mount from the Instance file system, because a remote daemon cannot see it. `serve` and `check-config` refuse a Sandbox environment that names `DOCKER_HOST`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH`, `DOCKER_CONTEXT` or `DOCKER_CONFIG`.
- The image has an SSH client. For `ssh://`, the Instance keeps an ssh wrapper and a `known_hosts` file in `<data_dir>/docker-ssh`. The wrapper runs ssh with `StrictHostKeyChecking=accept-new`: ssh trusts the host key that it gets on the first connection with no check, records it, and refuses a host key that changes after that. To trust the host key before the first connection, put its line in `<data_dir>/docker-ssh/known_hosts`.
- The Sandbox containers and their images are on the remote host, and `sandbox.memory` and `sandbox.cpus` apply there.

**Warning:** a user who can reach a Docker daemon has root on its host. Use a host that runs only the Sandboxes, and give the SSH key or the TLS client files only to the Instance.

### E2B

The `e2b` backend runs each round of a Steward session in an [E2B](https://e2b.dev) Sandbox. It needs no Docker daemon, so it works on Railway, Fly and Kubernetes (see [ADR 0006](adr/0006-sandboxes-off-the-instance-host.md)). Make an E2B API key in your E2B account and put it in the Instance environment:

```yaml
sandbox:
  backend: e2b
  e2b:
    # The variable that holds the E2B API key. Default: E2B_API_KEY.
    api_key_env: E2B_API_KEY
    # Only for a self-hosted E2B. Default: E2B's own service.
    # domain: e2b.example.com
  environments:
    default:
      # An E2B template ID or name. The template needs git. Default: base.
      template: base
    node-private:
      template: open-ship-node
      setup: |
        npm ci
      env: [NPM_TOKEN]
      # off turns off the internet access of the E2B Sandbox.
      network: off
```

- A Sandbox environment names an E2B `template` in place of an `image`. Make a template with the tools that a Repo needs, as you make an image for the `docker` backend. An environment with no `template` uses E2B's `base` template.
- `serve` and `check-config` refuse `image` and `sandbox.image` on the `e2b` backend, `template` on the other backends, `sandbox.e2b` on the other backends, and an unset key variable.
- `sandbox.memory` and `sandbox.cpus` do not apply: the template sets the size of the Sandbox. `serve` and `check-config` refuse them on the `e2b` backend.
- The setup script, the variables of the Sandbox environment and `network` work as on the `docker` backend. `network: off` turns off the internet access of the E2B Sandbox.
- The Sandbox gets the code as a git bundle and gives the new commits back as a git bundle. The Instance pushes them with the app token, as on the `docker` backend (ADR 0003).
- Commands run as `root` in `/workspace`. An E2B Sandbox lives for at most one hour after the last time the Instance used it. While a round uses the Sandbox, the Instance extends this time before a command, at most once in 10 minutes, and every 10 minutes while a coding tool session is open. E2B also limits the whole life of a Sandbox by plan: one hour on the Hobby plan and 24 hours on the Pro plan. When E2B removed the Sandbox, the next round makes a new one.
- Only the Instance's own E2B calls use the key. `serve` and `check-config` refuse a Sandbox environment that names the key variable, on each backend.
- `check-config` starts one E2B Sandbox of the default Sandbox environment, runs `git --version` in it and removes it. A wrong key prints `failing` with the E2B error.

**Warning:** model-written code in the Sandbox can read every variable of its Sandbox environment and send it out, as on the `docker` backend (ADR 0005). E2B runs the Sandbox, so E2B can see the code and those variables. The E2B API key can start more Sandboxes on your account and so cost money: give it only to the Instance.
