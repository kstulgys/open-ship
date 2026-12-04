# The node image of the Instance stack on the Docker host. The nodes run the Instance program, and a Steward round runs
# host git for its workspace and the docker CLI for the `docker` Sandbox backend. The stack mounts the socket of the
# Docker daemon into each node, so the CLI starts Sandbox containers on the daemon of the host. The bundle of the
# Instance program goes on top of this image and finds `rivetkit` in /app/node_modules: its native addon cannot be
# bundled. A Sandbox backend copies the pi-env daemon into each Sandbox. The bundle has no pi-env folder next to it, so
# the image installs pi-env, and OPEN_SHIP_PI_ENV_PACKAGE names its folder.
FROM oven/bun:1
ARG DOCKER_VERSION=28.5.1
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl git \
	&& rm -rf /var/lib/apt/lists/* \
	&& curl -fsSL "https://download.docker.com/linux/static/stable/$(uname -m)/docker-${DOCKER_VERSION}.tgz" \
		| tar -xz -C /usr/local/bin --strip-components=1 docker/docker \
	&& git --version && docker --version
WORKDIR /app
ARG RIVETKIT_VERSION
RUN bun add rivetkit@${RIVETKIT_VERSION}
ARG PI_ENV_VERSION
RUN bun add @earendil-works/pi-env@${PI_ENV_VERSION} \
	&& test -x node_modules/@earendil-works/pi-env/bin/pi-env-linux-x64/pi-env \
	&& test -x node_modules/@earendil-works/pi-env/bin/pi-env-linux-arm64/pi-env
ENV OPEN_SHIP_PI_ENV_PACKAGE=/app/node_modules/@earendil-works/pi-env
