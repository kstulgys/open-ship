# Back up and restore the data folder

The data folder holds all state of the Instance. It has the Runs, the Spend ledger and the GitHub App keys that the setup page wrote. It has the encrypted Subscription sign-ins and Personal sign-ins, and the signing key of dashboard sessions. It also has the device ID that some sign-in flows send, and the Setup token until setup ends. It is on the volume at `/data`. A copy of the volume moves the Instance to a new host. On the new host, the Runs that were in progress when the Instance stopped continue from where they stopped.

Stop the Instance before you copy the volume. A copy of a running SQLite file can be inconsistent. A Run keeps the paths of its files relative to the data folder. So a Review in progress continues on the copy.

Start the restored Instance only after the old one has stopped for good. Move the public URL to the new host. Two Instances that run at the same time on copies of the volume both answer each webhook.

On an Instance stack, also keep the clone with `open-ship.yml`, `.env` and `.alchemy/`, and the passphrase of the state. A later deploy or destroy of the stack needs them.

## On Docker

The deploy of the Docker host prints the names of the container and the volume as `container` and `volume`. Run these commands on the machine of the stack:

```sh
# Back up
docker stop <container>
docker run --rm -v <volume>:/data:ro -v "$PWD":/backup alpine tar czf /backup/open-ship-data.tgz -C /data .
docker start <container>
```

To restore on a new machine, deploy the stack there with the same `open-ship.yml` and `.env`. Follow [Docker on one machine](docker.md) tells. Then copy the backup into the new volume:

```sh
# Restore, with the names that the new deploy printed
docker stop <container>
docker run --rm -v <volume>:/data -v "$PWD":/backup:ro alpine sh -c 'rm -rf /data/* && tar xzpf /backup/open-ship-data.tgz -C /data'
docker start <container>
```

The local CI script `scripts/ci.sh` runs the same `tar` commands on a Docker volume in `test/image/smoke.sh`.

You can move an Instance that runs the image of 0.3 to the Docker host of the stack. Back up its volume as above, and keep `data_dir` of its Instance config as it was, such as `data_dir: /data`. Then deploy the stack with that Instance config, and restore the backup into the new volume. The Instance reads the data folder of 0.3 as it is. The Instance config of 0.3 can name key files on the volume, such as `/data/github-app/private-key.pem`. `check-config` on your computer cannot read them, so check `/healthz` after the deploy.

## On Fly

Fly takes a snapshot of each volume once a day. To take one now, use `flyctl` with the name of the app that the deploy printed:

```sh
fly volumes list -a <app>
fly volumes snapshots create <volume id>
```

To restore, make a new volume from a snapshot with `fly volumes create --snapshot-id <snapshot id>`. The Instance stack does not manage that volume. Copy its files into the volume of the stack. Or attach it to the Machine in place of the old one. This repository does not test a restore on Fly.

## On Hetzner

Hetzner Cloud makes no snapshot of a volume, so copy the data folder over SSH. The deploy made the server with an SSH key of its own. To sign in with yours, reset the root password of the server in the Hetzner Console, and add your key. Then stop the Instance, copy the volume, and start the Instance:

```sh
# Back up
ssh root@<server address> 'systemctl stop open-ship && tar czf - -C /mnt/open-ship-data . ; systemctl start open-ship' > open-ship-data.tgz

# Restore, on the server of a new deploy
ssh root@<server address> 'systemctl stop open-ship && tar xzpf - -C /mnt/open-ship-data ; systemctl start open-ship' < open-ship-data.tgz
```

The volume of a protected stage stays after a destroy of the server. This repository does not test a backup on Hetzner.

## With Docker Compose

The [VPS with Docker Compose page](compose.md) keeps the data in the named volume `open-ship-data`. Run these commands in the folder of the Instance:

```sh
# Back up
docker compose stop
docker run --rm -v open-ship-data:/data:ro -v "$PWD":/backup alpine tar czf /backup/open-ship-data.tgz -C /data .
docker compose start

# Restore on the new host, in a folder with compose.yaml, Caddyfile, .env and open-ship.yml
docker compose create
docker run --rm -v open-ship-data:/data -v "$PWD":/backup:ro alpine tar xzpf /backup/open-ship-data.tgz -C /data
docker compose up -d
```

`docker compose create` makes the volume and the containers, and starts nothing. With the `docker` Sandbox backend, do step 1 of [The Steward with Docker Compose](compose.md#the-steward-with-docker-compose) again on the new host.

The `compose.yaml` at the root of this repository keeps the data in the folder `./data`. Back it up with `sudo tar czf open-ship-data.tgz -C data .` while the Instance is stopped. Restore it with `mkdir data && sudo tar xzpf open-ship-data.tgz -C data && sudo chown -R 1000:1000 data`.

## On Kubernetes

Scale the StatefulSet to 0, then copy the volume or take a VolumeSnapshot. Scale it to 1 again after the copy:

```sh
kubectl scale statefulset open-ship --replicas=0
kubectl scale statefulset open-ship --replicas=1
```
