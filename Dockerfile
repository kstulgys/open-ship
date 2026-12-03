# Open Ship: one Bun process that serves one Instance. The data volume at /data is the only path it writes to.
FROM oven/bun:1.4.5-slim

RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates git ripgrep openssh-client \
	&& rm -rf /var/lib/apt/lists/*
# The docker Sandbox backend runs the docker CLI. It reaches the Docker daemon through a socket that the
# deployment mounts (see compose.yaml and docs/steward/sandbox.md), or a remote Docker host through
# ssh (openssh-client above) or tcp with TLS (sandbox.docker_host).
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production && bun pm cache rm
COPY src ./src
# A deployment that keeps its Instance config in its own copy of this repository gets it in the image as
# /app/open-ship.yml. Point OPEN_SHIP_CONFIG at it. The example is always present.
COPY open-ship.example.yml open-ship.yml* ./

# The `bun` user (uid 1000) has the uid of the `node` user of the earlier Node image. So a data volume of the Node
# image works with no change of owner.
RUN mkdir /data && chown bun:bun /data
USER bun
WORKDIR /data
VOLUME /data
# Dependencies read NODE_ENV, also under Bun.
ENV NODE_ENV=production \
	OPEN_SHIP_CONFIG=/data/open-ship.yml
EXPOSE 3000

ENTRYPOINT ["bun", "/app/src/cli.ts"]
CMD ["serve"]
