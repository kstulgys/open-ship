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
- `serve` and `check-config` refuse a `tcp://` host without `docker_cert_dir`, `docker_cert_dir` with a host that is not `tcp://`, `docker_ssh_key_file` with a host that is not `ssh://`, and these keys with the `local` or `e2b` backend.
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
- The setup script, the variables of the Sandbox environment and `network` work as on the `docker` backend. `network: off` turns off the internet access of the E2B Sandbox.
- The Sandbox gets the code as a git bundle and gives the new commits back as a git bundle. The Instance pushes them with the app token, as on the `docker` backend (ADR 0003).
- Commands run as `root` in `/workspace`. An E2B Sandbox lives for at most one hour after the last time the Instance used it. While a round uses the Sandbox, the Instance extends this time before a command, at most once in 10 minutes, and every 10 minutes while a coding tool session is open. E2B also limits the whole life of a Sandbox by plan: one hour on the Hobby plan and 24 hours on the Pro plan. When E2B removed the Sandbox, the next round makes a new one.
- Only the Instance's own E2B calls use the key. `serve` and `check-config` refuse a Sandbox environment that names the key variable, on each backend.
- `check-config` starts one E2B Sandbox of the default Sandbox environment, runs `git --version` in it and removes it. A wrong key prints `failing` with the E2B error.

**Warning:** model-written code in the Sandbox can read every variable of its Sandbox environment and send it out, as on the `docker` backend (ADR 0005). E2B runs the Sandbox, so E2B can see the code and those variables. The E2B API key can start more Sandboxes on your account and so cost money: give it only to the Instance.
