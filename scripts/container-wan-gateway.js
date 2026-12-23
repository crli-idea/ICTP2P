import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';

const lan = process.env.ICTP_LAN_CIDR;
const node = process.env.ICTP_LAN_NODE;
const wan = process.env.ICTP_WAN_IP;
const forward = process.env.ICTP_NAT_FORWARD === '1';
const goLab = process.env.ICTP_GO_LAB === '1';
const publicNet = goLab ? '198.18.1' : '198.18.0';
const privateNet = goLab ? '172.29' : '172.28';
if (![1,2].some(i=>lan===`${privateNet}.${i}.0/24` && node===`${privateNet}.${i}.10` && wan===`${publicNet}.${100+i}`)) {
  throw new Error('Invalid WAN lab address configuration');
}
const route = execFileSync('ip', ['route', 'get', `${publicNet}.10`], {encoding:'utf8'});
const wanDev = route.match(/\bdev (\w+)/)?.[1];
const lanDev = execFileSync('ip', ['-o', '-4', 'address', 'show'], {encoding:'utf8'})
  .split('\n').find(line => line.includes(node.replace(/\.10$/, '.1') + '/24'))?.match(/^\d+: (\w+)/)?.[1];
if (!wanDev || !lanDev || wanDev === lanDev) throw new Error('Could not identify WAN and LAN interfaces');
const rules = `
table ip wan_gate {
  set outbound_peers { type ipv4_addr; flags timeout; timeout 90s; }
  chain prerouting { type filter hook prerouting priority raw; policy accept;
    iifname "${wanDev}" ip saddr != ${publicNet}.10 udp dport 51820 ip saddr != @outbound_peers drop
  }
  chain forward { type filter hook forward priority -50; policy accept;
    iifname "${lanDev}" oifname "${wanDev}" udp sport 51820 update @outbound_peers { ip daddr timeout 90s }
  }
}
table ip wan_nat {
  chain prerouting { type nat hook prerouting priority dstnat; policy accept;
    ${forward ? `iifname "${wanDev}" udp dport 51820 counter dnat to ${node}:51820` : ''}
  }
  chain postrouting { type nat hook postrouting priority srcnat; policy accept;
    ip saddr ${lan} oifname "${wanDev}" udp sport 51820 counter snat to ${wan}:51820
    ip saddr ${lan} oifname "${wanDev}" counter masquerade
  }
}
table inet wan_filter {
  chain forward { type filter hook forward priority 0; policy drop;
    ct state established,related accept
    iifname "${lanDev}" oifname "${wanDev}" ip daddr ${publicNet}.0/24 accept
    ${forward ? `iifname "${wanDev}" oifname "${lanDev}" ip daddr ${node} udp dport 51820 accept` : ''}
  }
}
`;
await writeFile('/tmp/wan-rules.nft', rules);
execFileSync('nft', ['-f', '/tmp/wan-rules.nft']);
const latency = Number(process.env.ICTP_WAN_LATENCY_MS || 25);
const loss = Number(process.env.ICTP_WAN_LOSS_PCT || 0);
if (!Number.isFinite(latency) || latency < 0 || latency > 1000 || !Number.isFinite(loss) || loss < 0 || loss > 30) {
  throw new Error('Invalid WAN impairment settings');
}
execFileSync('tc', ['qdisc','replace','dev',wanDev,'root','netem','delay',`${latency}ms`,'loss',`${loss}%`]);
console.log(`WAN gateway ${wan} -> ${lan}: NAT, ${latency} ms delay, ${loss}% loss, UDP forward ${forward ? 'on' : 'off'}`);
setInterval(() => {}, 60000);
