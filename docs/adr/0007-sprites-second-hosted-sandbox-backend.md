# Sprites is the second hosted Sandbox backend

The tutorials now use Fly as the running example, and an Instance on Fly has no Docker daemon. Before this decision, its Steward could run Sandboxes only on E2B or on a remote Docker host, and each needs a second account or a second server. A new `sprites` backend runs each round in a Fly Sprite. A Sprite is a Firecracker microVM that Fly runs, and its token comes from the Fly account that already runs the Instance, so the Steward on Fly needs no second vendor. A microVM also isolates the round from the Instance more strongly than a container on the same host does. A Sprite cannot start from a custom image or template, so a Sandbox environment on `sprites` has no image: its setup script prepares the Sprite. The limits of ADR 0003, ADR 0005 and ADR 0006 stay: the code goes in and the commits come out as git bundles, the Instance pushes with the app token, and the Sprites token never enters a Sandbox.

## Considered Options

- E2B only: it works on Fly, but the Operator needs an E2B account and a second bill.
- A Docker daemon in the Instance Machine: it needs root and a bigger Machine, and a container escape reaches the Instance secrets on the same Machine.
- A backend that makes one Fly Machine for each round through the Machines API: it gives the same isolation as a Sprite, but it is a larger build. Open Ship would have to make the image, the Machine and the command channel itself.
