#!/bin/bash
set -euo pipefail
cd "$HOME/.local/share/ictp-web"
umask 077
host=et.1663543.xyz
site=/etc/nginx/conf.d/$host.conf
portal=/var/www/1663543-portal/aliyun-services.html
test -f initialized
systemctl --user is-active ictp-web
curl -fsS http://127.0.0.1:11211/ | grep -q 'EasyTier Dashboard'
sudo -v
sudo nginx -t
sudo certbot certonly --nginx --non-interactive --keep-until-expiring --cert-name "$host" -d "$host"
backup=$(sudo mktemp -d /var/backups/ictp-web.XXXXXXXX)
echo "Backup: $backup"
if [[ -e $site ]]; then sudo cp -p "$site" "$backup/site"; fi
sudo cp -p "$portal" "$backup/portal"
rollback() {
    if sudo test -f "$backup/site"; then
        sudo cp -p "$backup/site" "$site"
    else
        sudo rm -f "$site"
    fi
    sudo cp -p "$backup/portal" "$portal"
    sudo nginx -t && sudo systemctl reload nginx
}
trap rollback ERR
sudo install -m 644 web.nginx "$site"
sudo nginx -t
sudo systemctl reload nginx
sleep 1
curl -fsS --max-time 10 --resolve "$host:443:127.0.0.1" "https://$host/" | grep -q 'EasyTier Dashboard'
if ! grep -q "https://$host/" "$portal"; then
    python3 - "$portal" <<'PY'
from pathlib import Path
import sys
html = Path(sys.argv[1]).read_text()
assert html.count('  </nav>') == 1
Path('portal.html').write_text(html.replace('  </nav>', '''    <a href="https://et.1663543.xyz/" target="_blank" rel="noopener noreferrer">
      <i aria-hidden="true">E</i><span><strong>EasyTier</strong><small>虚拟网络管理</small></span>
      <code>et.1663543.xyz</code><b>打开 ↗</b>
    </a>
  </nav>'''))
PY
    sudo install -m 644 portal.html "$portal"
fi
curl -fsS --resolve all.1663543.xyz:443:127.0.0.1 https://all.1663543.xyz/ | grep -q 'https://et.1663543.xyz/'
trap - ERR
echo "Ready: https://$host/"
