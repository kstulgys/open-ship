# Changelog

## 0.5.0

Open Ship goes back to one Bun process on SQLite, and `bun alchemy deploy` deploys it as one container or server and one volume on Docker, Fly or Hetzner. The Docker image is back. 0.5.0 reads a 0.3 data folder as it is. It does not read the data of a 0.4 Instance stack: deploy it on a new data folder, and connect the Personal sign-ins again. See [the release notes](docs/releases/0.5.0.md).

## 0.4.1

`import-0.3 --instance` imports a 0.3 data folder into one Instance of a shared Instance stack, and each month of Spend is in a Rivet object of its own. To upgrade, deploy the new tag. See [the release notes](docs/releases/0.4.1.md).

## 0.4.0

The Instance is an Alchemy program, and its Runs live on Rivet. An Operator deploys an Instance stack with `bun alchemy deploy` on Docker, Fly, Hetzner or Rivet Cloud. The Docker image and the Railway template are retired. To upgrade from 0.3, see [the release notes](docs/releases/0.4.0.md).
