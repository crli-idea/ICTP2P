FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    xrdp xorgxrdp xterm xfonts-base xauth dbus-x11 ssl-cert && \
    useradd -m -s /bin/bash tester && \
    printf '%s\n' '#!/bin/sh' 'exec xterm -geometry 100x32+80+80 -bg navy -fg white -fn 10x20' > /home/tester/.xsession && \
    chmod 755 /home/tester/.xsession && \
    adduser xrdp ssl-cert && apt-get clean
CMD ["sh", "-ec", "sh /usr/share/xrdp/socksetup && xrdp-sesman && xrdp && sleep 300"]
