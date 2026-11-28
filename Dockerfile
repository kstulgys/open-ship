# Open Ship: one Node 22 process that serves one Instance. The data volume at /data is the only path it writes to.
FROM node:22-bookworm-slim

RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates git ripgrep openssh-client \
	&& rm -rf /var/lib/apt/lists/*
# The docker Sandbox backend runs the docker CLI. It reaches the Docker daemon through a socket that the
# deployment mounts (see compose.yaml and "Sandbox backend" in docs/steward.md), or a remote Docker host through
# ssh (openssh-client above) or tcp with TLS (sandbox.docker_host).
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
# A deployment that keeps its Instance config in its own copy of this repository gets it in the image as
# /app/open-ship.yml. Point OPEN_SHIP_CONFIG at it. The example is always present.
COPY open-ship.example.yml open-ship.yml* ./

RUN mkdir /data && chown node:node /data
USER node
WORKDIR /data
VOLUME /data
ENV NODE_ENV=production \
	OPEN_SHIP_CONFIG=/data/open-ship.yml
EXPOSE 3000

ENTRYPOINT ["node", "--disable-warning=ExperimentalWarning", "/app/src/cli.ts"]
CMD ["serve"]
