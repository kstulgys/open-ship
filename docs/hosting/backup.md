# Back up and restore an Instance stack

The Rivet engine of the Instance stack holds all state of the Instance: the Runs, the Spend, the Personal sign-ins and the sign-in keys of the dashboard. Its storage depends on the host. The deploy also keeps the state of the stack on your computer: the folder `.alchemy/`, which needs `ALCHEMY_STATE_PASSPHRASE` to read its secrets. On each host, back up these four with the storage:

- `.alchemy/` in the clone,
- `.env` and `open-ship.yml`,
- `ALCHEMY_STATE_PASSPHRASE`, in a secret manager,
- the sign-in key in `OPEN_SHIP_SIGN_IN_KEY`, when the Instance has Personal sign-ins. A restored Instance with another key cannot open them.

Without `.alchemy/`, a deploy does not know the resources of the stack, and it makes new ones.

## On Docker

The engine keeps its data in the Docker volume of the resource `RivetData`, mounted at `/var/lib/rivet`. Stop the engine while you copy the volume, because a copy of a volume that the engine writes can be inconsistent. Run these commands on the machine, in the clone:

```sh
engine=$(docker service ls -q --filter label=alchemy::stage=prod --filter label=alchemy::id=RivetEngine)
volume=$(docker volume ls -q --filter label=alchemy::stage=prod --filter label=alchemy::id=RivetData)

# Back up
docker service scale "$engine=0"
docker run --rm -v "$volume":/data:ro -v "$PWD":/backup alpine tar czf /backup/rivet-data.tgz -C /data .
docker service scale "$engine=1"
tar czf stack-state.tgz .alchemy .env open-ship.yml
```

To restore on the same machine, stop the engine, put the copy back, and start it:

```sh
docker service scale "$engine=0"
docker run --rm -v "$volume":/data -v "$PWD":/backup:ro alpine sh -c 'rm -rf /data/* && tar xzpf /backup/rivet-data.tgz -C /data'
docker service scale "$engine=1"
```

The Runs that were in progress continue from where they stopped. The server of the stack keeps no state that a restore needs.

Release 0.4.0 has no tested way to move a Docker stack to a new machine. The maintainers have not restored `.alchemy/` on a machine where its resources do not exist. Keep the old machine until a later release gives the steps.

## On Fly

Each engine Machine has a Fly volume, and the engine keeps its object data in a Tigris bucket of the stack. Fly takes a daily snapshot of each volume and keeps it for 5 days. To restore, make a volume from a snapshot in the Fly dashboard, and attach it in place of the old one. Keep `.alchemy/` and the passphrase: the deploy needs them to update the stack.

## On Hetzner

The engine keeps its data on a Hetzner Volume. Take a snapshot of the Volume, or turn on backups for its server, in the Hetzner console. Keep `.alchemy/` and the passphrase: the deploy needs them to update the stack.

## On Rivet Cloud

Rivet Cloud runs the Rivet engine, its storage and its backups. Keep `.alchemy/` and the passphrase: the deploy needs them to update the server on Fly and the pool.
