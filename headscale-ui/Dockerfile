FROM golang:1.27.3-alpine AS build
WORKDIR /build
ADD --checksum=sha256:77dcadd5e9f6620a20152508af38d65e61aef2c9977bdc031d76db3355e54300 https://codeload.github.com/juanfont/headscale/tar.gz/refs/tags/v0.29.8 /tmp/headscale.tar.gz
RUN apk add --no-cache patch && tar -xzf /tmp/headscale.tar.gz --strip-components=1
COPY pending.patch /tmp/pending.patch
RUN patch -p1 < /tmp/pending.patch
ADD --checksum=sha256:908e66e04af6c8dc6b00dd3b54de088e2e81e5ed866284fd6c2fb3c2d1c7a3f6 https://registry.npmjs.org/@xterm/xterm/-/xterm-6.0.0.tgz /tmp/xterm.tgz
ADD --checksum=sha256:26003b4517a132b64e4ff228fd88a5fda3fff5e606c76093f6dcff772e9ecec0 https://registry.npmjs.org/@xterm/addon-fit/-/addon-fit-0.11.0.tgz /tmp/fit.tgz
COPY ssh.patch build-client.sh /tmp/
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    sh /tmp/build-client.sh
COPY ictp-ssh/ /tmp/tool/
COPY build-ssh-tools.sh /tmp/
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    sh /tmp/build-ssh-tools.sh
COPY index.html app.js style.css ssh.html ssh.js ssh.css hscontrol/console/
COPY console.go console_test.go ca.go ca_test.go enroll.go hscontrol/
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 go test -mod=readonly -run 'TestConsole|TestRegistrationFollowupReleasesRejectedSession' ./hscontrol
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 go build -trimpath -mod=readonly -ldflags=-s -o /tmp/headscale ./cmd/headscale

FROM ghcr.io/juanfont/headscale:0.29.8
COPY --from=build /build/LICENSE /licenses/headscale/LICENSE
COPY --from=build /tmp/headscale /ko-app/headscale
