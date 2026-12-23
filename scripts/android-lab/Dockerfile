FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get -o Acquire::Retries=2 -o Acquire::ForceIPv4=true update -qq && \
    apt-get -o Acquire::Retries=2 -o Acquire::ForceIPv4=true install -y --no-install-recommends \
    ca-certificates unzip python3-minimal socat libpulse0 libgl1 libnss3 libxcomposite1 \
    libxkbcommon0 libx11-6 libxcb1 libasound2t64 libxi6 libxrender1 libxtst6 libxrandr2 \
    libxext6 libdbus-1-3 libfontconfig1 libxfixes3 libxdamage1 libvulkan1 libpng16-16t64 && \
    rm -rf /var/lib/apt/lists/*
ENV ANDROID_HOME=/opt/android-sdk ANDROID_SDK_ROOT=/opt/android-sdk \
    ANDROID_AVD_HOME=/data/avd HOME=/data \
    PATH=/opt/android-sdk/emulator:/opt/android-sdk/platform-tools:$PATH
WORKDIR /opt/android-sdk
COPY SHA256SUMS /tmp/archives.sha256
RUN --mount=type=bind,from=sdk,target=/archives \
    (cd /archives && sha256sum -c /tmp/archives.sha256) && \
    unzip -q /archives/emulator-linux_x64-16970787.zip && \
    unzip -q /archives/platform-tools_r37.0.3-linux.zip && \
    mkdir -p system-images/android-30/default && \
    unzip -q /archives/x86_64-30_r11.zip -d system-images/android-30/default && \
    mkdir -p /data && chown ubuntu:ubuntu /data && \
    ldd emulator/qemu/linux-x86_64/qemu-system-x86_64-headless
RUN apt-get -o Acquire::Retries=2 -o Acquire::ForceIPv4=true update -qq && \
    apt-get -o Acquire::Retries=2 -o Acquire::ForceIPv4=true install -y --no-install-recommends python3 && \
    rm -rf /var/lib/apt/lists/* && \
    python3 -c 'import json, http.server, subprocess, pathlib'
USER ubuntu
ENTRYPOINT ["/bin/bash","/lab/start.sh"]
