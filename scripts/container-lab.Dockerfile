FROM ubuntu:24.04

RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends iproute2 wireguard-tools nftables iputils-ping ca-certificates && rm -rf /var/lib/apt/lists/*

COPY --from=node-dist /node /usr/local/bin/node
RUN chmod 755 /usr/local/bin/node

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY web ./web
COPY scripts/container-lab-origin.js ./scripts/container-lab-origin.js
COPY scripts/container-lab-control.js ./scripts/container-lab-control.js
COPY scripts/container-lab-node.js ./scripts/container-lab-node.js
COPY scripts/container-wan-gateway.js ./scripts/container-wan-gateway.js

EXPOSE 8787 8788 8790 8791 51820/udp
