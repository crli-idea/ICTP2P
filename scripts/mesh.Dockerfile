FROM golang:1.27.3-alpine AS builder
WORKDIR /build
COPY go.mod .
COPY internal ./internal
COPY cmd ./cmd
RUN --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 go test -count=1 ./cmd/... ./internal/... && \
    CGO_ENABLED=0 go build -o /out/ ./cmd/...

FROM ictp2p-node:wan-lab
COPY --from=builder /out/control /out/node /usr/local/lib/ictp/
COPY src ./src
COPY web ./web
COPY scripts/container-lab-origin.js scripts/container-wan-gateway.js scripts/mesh-node.js scripts/mesh-lab-check.js ./scripts/
