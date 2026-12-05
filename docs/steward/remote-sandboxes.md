# Sandboxes off the Instance host

## Remote Docker host

The `docker` backend can use a Docker daemon on another host, such as a VM with Docker, when the Instance runs on a platform with no Docker daemon (see [ADR 0006](../adr/0006-sandboxes-off-the-instance-host.md)). Set `sandbox.docker_host` to an `ssh://` or a `tcp://` URL:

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
- `serve` and `check-config` refuse a `tcp://` host without `docker_cert_dir`, `docker_cert_dir` with a host that is not `tcp://`, `docker_ssh_key_file` with a host that is not `ssh://`, and these keys with the `local`, `e2b`, `sprites` or `remote` backend.
- Only the Instance's own docker commands get these settings. For them, the Instance sets `DOCKER_HOST`, and for `tcp://` also `DOCKER_TLS_VERIFY` and `DOCKER_CERT_PATH`. Without `docker_host`, those commands get the Docker variables of the Instance environment, as before.
- The TLS files and the SSH key never enter a Sandbox. The backend sends the code into the container with `docker cp` and uses no bind mount from the Instance file system, because a remote daemon cannot see it. `serve` and `check-config` refuse a Sandbox environment that names `DOCKER_HOST`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH`, `DOCKER_CONTEXT` or `DOCKER_CONFIG`.
- The image has an SSH client. For `ssh://`, the Instance keeps an ssh wrapper and a `known_hosts` file in `<data_dir>/docker-ssh`. The wrapper runs ssh with `StrictHostKeyChecking=accept-new`: ssh trusts the host key that it gets on the first connection with no check, records it, and refuses a host key that changes after that. To trust the host key before the first connection, put its line in `<data_dir>/docker-ssh/known_hosts`.
- The Sandbox containers and their images are on the remote host, and `sandbox.memory` and `sandbox.cpus` apply there.

**Warning:** a user who can reach a Docker daemon has root on its host. Use a host that runs only the Sandboxes, and give the SSH key or the TLS client files only to the Instance.

## E2B

The `e2b` backend runs each round of a Steward session in an [E2B](https://e2b.dev) Sandbox. It needs no Docker daemon, so it works on Railway, Fly and Kubernetes (see [ADR 0006](../adr/0006-sandboxes-off-the-instance-host.md)). Make an E2B API key in your E2B account and put it in the Instance environment:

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
- The setup script, the variables of the Sandbox environment and `network` work as on the `docker` backend. `network: off` turns off the internet access of the E2B Sandbox. Then the Instance reads the internet access back from E2B. When the Sandbox does not report it off, the Instance destroys the Sandbox, and the round stops before the model runs (see [Network off](sandbox.md#network-off)).
- The Sandbox gets the code as a git bundle and gives the new commits back as a git bundle. The Instance pushes them with the app token, as on the `docker` backend (ADR 0003).
- Commands run as `root` in `/workspace`. An E2B Sandbox lives for at most one hour after the last time the Instance used it. While a round uses the Sandbox, the Instance extends this time before a command, at most once in 10 minutes, and every 10 minutes while a coding tool session is open. E2B also limits the whole life of a Sandbox by plan: one hour on the Hobby plan and 24 hours on the Pro plan. When E2B removes the Sandbox during a round, the round fails with an error and the session ends (see [Steward](../steward.md)).
- Only the Instance's own E2B calls use the key. `serve` and `check-config` refuse a Sandbox environment that names the key variable, on each backend.
- `check-config` starts one E2B Sandbox of the default Sandbox environment, runs `git --version` in it and removes it. With `network: off`, it reads the internet access back first. A wrong key prints `failing` with the E2B error.

**Warning:** model-written code in the Sandbox can read every variable of its Sandbox environment and send it out, as on the `docker` backend (ADR 0005). E2B runs the Sandbox, so E2B can see the code and those variables. The E2B API key can start more Sandboxes on your account and so cost money: give it only to the Instance.

## Sprites

The `sprites` backend runs each round of a Steward session in a [Fly Sprite](https://docs.fly.io/sprites/): a Firecracker microVM that Fly runs. It needs no Docker daemon and no second vendor for an Instance on Fly, because the Sprites token comes from the same Fly account (see [ADR 0007](../adr/0007-sprites-second-hosted-sandbox-backend.md)). Make a Sprites token at [sprites.dev/account](https://sprites.dev/account) and put it in the environment of the deploy, such as in `.env` of the clone (`SPRITES_TOKEN=<token>`):

```yaml
sandbox:
  backend: sprites
  sprites:
    # The variable that holds the Sprites token. Default: SPRITES_TOKEN.
    token_env: SPRITES_TOKEN
    # Only for a proxy in front of the Sprites API. Default: Fly's own service.
    # api_url: https://api.sprites.dev
  environments:
    node-private:
      # A Sprite has no image: the setup script prepares it.
      setup: |
        npm config set //registry.npmjs.org/:_authToken "$NPM_TOKEN"
        npm ci
      env: [NPM_TOKEN]
```

- A Sprite starts from Fly's base Sprite, an Ubuntu system with Node.js, Python, Go and git. It cannot start from your own image or template. The setup script of the Sandbox environment installs what a Repo needs, at the start of each round.
- `serve` and `check-config` refuse `image`, `template` and `sandbox.image` on the `sprites` backend, `sandbox.sprites` on the other backends, and an unset token variable.
- `sandbox.memory` and `sandbox.cpus` do not apply: Fly sets the size of each Sprite. `sandbox.e2b` does not apply either. `serve` and `check-config` refuse these keys on the `sprites` backend.
- A Sprite has open outbound network by default. For `network: off`, the Instance sets a network policy on the Sprite that denies every domain, before the Sprite runs a command. Then it reads the policy back. When the Sprite does not report the deny policy, the Instance removes the Sprite. The round stops before the model runs, and the Steward posts an error comment. After an Instance restart, the Instance reads the policy again before it uses the Sprite of a round. The policy works through DNS: a denied domain does not resolve, and the Sprite cannot connect to an IP address that it did not get from an allowed domain. The setup script also runs with the network off.
- The setup script and the variables of the Sandbox environment work as on the `docker` backend. Each command gets the variables on its stdin. They never go in the URL of a Sprites API call.
- The Sprite gets the code as a git bundle and gives the new commits back as a git bundle. The Instance pushes them with the app token, as on the `docker` backend (ADR 0003). The code bundle goes in as a stream, so a bundle larger than 16 MiB (the limit of one Sprites file write) works.
- Commands run as the default user of the Sprite, in `~/workspace`. The Sprite name is `open-ship-<Sandbox id>`, so a round finds its Sprite again after an Instance restart. A name has at most 63 characters: for a longer one, the Instance cuts the Sandbox id and adds a short hash of it. When a round ends, the Instance removes its Sprite. Before it makes a Sprite, it removes a half-made Sprite with the same name that a crash left.
- A Sprite pauses after about 30 seconds with no running command, and keeps its disk. A coding tool session keeps one command open, so the Sprite does not pause while the Steward works.
- Only the Instance's own Sprites calls use the token. `serve` and `check-config` refuse a Sandbox environment that names the token variable, on each backend.
- `check-config` starts one Sprite of the default Sandbox environment, runs `git --version` in it and removes it. With `network: off`, the Sprite gets the deny policy first, and the check reads it back. A wrong token prints `failing` with the Sprites error, such as `Sprites API error 401: authentication failed`.

Plan limits and prices, checked on 2026-11-29 at [docs.fly.io/about/free-plan](https://docs.fly.io/about/free-plan) and [fly.io/sprites](https://fly.io/sprites/):

- The Free plan allows up to 3 Sprites. Each Steward round uses one Sprite, and `check-config` uses one more while it runs. Pay As You Go lifts the limits of the Free plan.
- Fly also limits how many new Sprites an organization makes each minute, and how many run at the same time. Above a limit, the Sprites API answers `429`, and the round fails with that error. The Fly docs did not give the numbers on that date.
- A Sprite costs $0.0385 for each CPU-hour that it uses and $0.021875 for each GB-hour of memory that it uses. Its disk costs $0.000683 a GB-hour while it runs and $0.000027 a GB-hour while it is cold. A paused Sprite costs nothing for CPU or memory.

**Warning:** model-written code in the Sprite can read every variable of its Sandbox environment and send it out, as on the `docker` backend (ADR 0005). Fly runs the Sprite, so Fly can see the code and those variables. The Sprites token can start more Sprites on your Fly account and so cost money: give it only to the Instance.

## Remote Sandbox service

The `remote` backend runs each round of a Steward session in a Sandbox on a Sandbox service. The Operator chooses the service. The Instance talks to it with a small HTTP protocol: see [Remote Sandbox protocol](remote-sandbox-protocol.md). Put the bearer token of the service in the Instance environment:

```yaml
sandbox:
  backend: remote
  remote:
    # The base URL of the Sandbox service. Required.
    url: https://sandboxes.example.com
    # The variable that holds the bearer token of the service. Default: REMOTE_SANDBOX_TOKEN.
    token_env: REMOTE_SANDBOX_TOKEN
  environments:
    node-private:
      # The service starts each Sandbox from its own base: the setup script prepares it.
      setup: |
        npm ci
      env: [NPM_TOKEN]
      network: off
```

- A Sandbox starts from the base of the service. It cannot start from your own image or template. The setup script of the Sandbox environment installs what a Repo needs, at the start of each round.
- `serve` and `check-config` refuse `image`, `template`, `sandbox.image`, `sandbox.memory` and `sandbox.cpus` on the `remote` backend, `sandbox.remote` on the other backends, a missing URL, and an unset token variable.
- The Instance sends the Sandbox environment to the service when it creates a Sandbox: its name, its setup script, its network setting and the values of its variables. The service gives the variables to each command.
- A Repo can ask for a larger Sandbox with `steward.sandbox_size: large` in its Repo config (see [Turn on the Steward in a Repo](../steward.md#turn-on-the-steward-in-a-repo)). The Instance sends the size in the create request, and the service sets the CPU, memory and disk of each size. The merge of `update_branch: behind` asks for `small`, and a service with no `small` size uses its default size for it. A request with no size gets the default size of the service. The other backends do not read `steward.sandbox_size`, and `check-config` says so.
- With `network: off`, the service must enforce it. The Instance reads the network setting back from the service. When the service does not report `off`, the Instance destroys the Sandbox. The round stops before the model runs, and the Steward posts an error comment. After an Instance restart, the Instance reads the setting again before it uses the Sandbox of a round.
- The Sandbox gets the code as a git bundle and gives the new commits back as a git bundle. The Instance pushes them with the app token, as on the `docker` backend (ADR 0003).
- The Sandbox id on the service is the id of the round, so a round finds its Sandbox again after an Instance restart. When a round ends, the Instance destroys its Sandbox.
- Only the Instance's own calls to the service use the token, in the `Authorization` header. `serve` and `check-config` refuse a Sandbox environment that names the token variable, on each backend.
- `check-config` creates one Sandbox of the default Sandbox environment, runs `git --version` in it and destroys it. With `network: off`, it reads the network setting back first. A wrong token prints `failing` with the error of the service, such as `Remote Sandbox API error 401: authentication failed`.

**Warning:** model-written code in the Sandbox can read every variable of its Sandbox environment and send it out, as on the `docker` backend (ADR 0005). The service runs the Sandbox, so the service can see the code and those variables. The token can create Sandboxes on the service: give it only to the Instance.
