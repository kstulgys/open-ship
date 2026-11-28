# Steward Sandboxes can run off the Instance host, on a remote Docker host or on E2B

Railway, Fly and most Kubernetes clusters give a container no Docker daemon, so an Instance there had no safe Sandbox for the Steward. The `docker` backend can now use a Docker daemon on another host, and a new `e2b` backend runs each round in an E2B sandbox. E2B is the first hosted provider because it is open source, can be self-hosted, and is the most used of the options. The limit of ADR 0003 stays: the code goes in and the commits come out as git bundles, and the Instance pushes with the app token. The E2B API key and the remote Docker host credentials never enter a Sandbox, as ADR 0005 says for the other Instance secrets.

## Considered Options

- Remote Docker host only: no vendor, but an Operator on Railway still needs a VM.
- Daytona, Modal or Agent37 as the first provider. Each one is a fit, and each one can come later as another backend.
- Isolation in the Instance container (bubblewrap, nsjail): these platforms do not give the container the privileges that this needs.
