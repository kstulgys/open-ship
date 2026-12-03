# Back up and restore the data volume

The data volume holds all state of the Instance: the Runs, the Spend ledger, the GitHub App keys that `setup` wrote, the encrypted Subscription sign-ins, the encrypted Personal sign-ins, the signing key of dashboard sessions, the device ID that some sign-in flows send and, until setup ends, the Setup token. A copy of the volume moves the Instance to a new host. On the new host, the Runs that were in progress when the Instance stopped continue from where they stopped.

Stop the Instance before you copy the volume. A copy of a running SQLite file can be inconsistent. On the new host, mount the copy at any path and set `data_dir` to it. A Run keeps the paths of its files relative to the data folder, so a Review in progress continues.

With a Docker volume (the local CI script `scripts/ci.sh` runs these steps in `test/image/smoke.sh`):

```sh
# Back up
docker stop open-ship
docker run --rm -v open-ship-data:/data:ro -v "$PWD":/backup alpine tar czf /backup/open-ship-data.tgz -C /data .

# Restore on the new host
docker volume create open-ship-data
docker run --rm -v open-ship-data:/data -v "$PWD":/backup:ro alpine tar xzpf /backup/open-ship-data.tgz -C /data
docker run -d --name open-ship -p 3000:3000 --env-file .env -v open-ship-data:/data open-ship
```

With Docker Compose and the `./data` folder:

```sh
# Back up
docker compose stop
sudo tar czf open-ship-data.tgz -C data .
docker compose start

# Restore on the new host, in a clone of this repository
mkdir data && sudo tar xzpf open-ship-data.tgz -C data && sudo chown -R 1000:1000 data
docker compose up -d
```

On Fly, use volume snapshots (`fly volumes snapshots create <volume id>`, then `fly volumes create open_ship_data --snapshot-id <snapshot id>`). On Railway, use the volume backups of the service. On Kubernetes, scale the StatefulSet to 0, then copy the volume or take a VolumeSnapshot.

Start the restored Instance only after the old one has stopped for good, and move the public URL to the new host. Two Instances that run at the same time on copies of the volume both answer each webhook.
