# VPS with Docker Compose

`compose.yaml` runs one Instance with the data folder `./data` on the host.

1. Clone this repository on the VPS and build the image:

   ```sh
   git clone https://github.com/kstulgys/open-ship.git && cd open-ship
   docker compose build
   ```

2. Make the data folder, owned by uid 1000 (the `node` user in the image):

   ```sh
   mkdir data && sudo chown 1000:1000 data
   ```

3. Put the model API keys in `.env`:

   ```sh
   cp open-ship.example.env .env    # then edit .env
   ```

4. Create the GitHub App. Open an SSH tunnel for port 3000 from your computer, then run this on the VPS and open `http://localhost:3000` in your browser:

   ```sh
   docker compose run --rm -p 3000:3000 open-ship setup --url https://open-ship.example.com --host 0.0.0.0 --org acme
   ```

   `setup` creates `data/open-ship.yml` from the example. Edit it: set the Model roles, the Credentials and `repos:`.

5. Start the Instance:

   ```sh
   docker compose up -d
   docker compose logs -f open-ship    # "Open Ship listening on http://0.0.0.0:3000"
   ```

6. Put a reverse proxy with HTTPS (Caddy, nginx, Traefik) in front of port 3000, at the URL that you gave to `setup`.

To deploy a new version, run `git pull && docker compose up -d --build`. Compose stops the old container before it starts the new one.
