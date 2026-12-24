(() => {
  function el(tag, text, css) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (css) node.style.cssText = css;
    return node;
  }
  const link = (text, href) => {
    const a = el(
      "a",
      text,
      "color:var(--p-primary-color,#087c6b);text-decoration:underline;text-underline-offset:3px",
    );
    a.href = href;
    return a;
  };
  function render({ networks, now }, route, query) {
    const devices = new Map();
    for (const network of networks)
      for (const m of network.Members) {
        if (!devices.has(m.ID))
          devices.set(m.ID, { ID: m.ID, name: m.Name, rows: [] });
        devices.get(m.ID).rows.push({ network, m });
      }
    const byDevice = route === "deviceList",
      home = !route || route === "dashboard";
    const filter = new URLSearchParams(query).get("ictp");
    const box = el("section", "", "padding:18px 22px;overflow-wrap:anywhere");
    box.id = "ictp-networks";
    box.className = "console-panel";
    const title = el(
      "header",
      "",
      "display:flex;align-items:center;gap:12px;flex-wrap:wrap;justify-content:space-between",
    );
    title.append(
      el(
        "h2",
        home
          ? "ICTP2P · 扫码组网"
          : byDevice
            ? "ICTP2P · 设备列表"
            : "ICTP2P · 虚拟网络",
      ),
      el("span", `${networks.length} 个网络 · ${devices.size} 台设备`),
    );
    box.append(title);
    if (filter) box.append(link("显示全部", "#/h/" + route));
    const list = byDevice
      ? [...devices.values()]
      : networks.map((n) => ({
          ID: n.ID,
          name: n.Label,
          subnet: n.Subnet,
          rows: n.Members.map((m) => ({ m, network: n })),
        }));
    const shown = list.filter((item) => !filter || item.ID === filter);
    if (!shown.length)
      box.append(el("p", filter ? "此记录已移除。" : "暂无扫码组网记录。"));
    for (const item of shown) {
      const name = el(
        "div",
        "",
        "display:flex;align-items:center;flex-wrap:wrap;gap:12px;margin:16px 0 6px",
      );
      const strong = el("strong", item.name);
      strong.title = item.ID;
      name.append(
        strong,
        el("code", byDevice ? item.ID.slice(0, 10) : item.subnet, "opacity:.8"),
        el("small", item.rows.length + (byDevice ? " 个网络" : " 台设备")),
      );
      box.append(name);
      for (const { network, m } of item.rows) {
        const row = el(
          "div",
          "",
          "display:grid;grid-template-columns:repeat(auto-fit,minmax(min(140px,100%),1fr));gap:6px 14px;padding:10px 0;border-top:1px solid #8094a333",
        );
        const status = el(
          "span",
          !m.LastSync
            ? "等待同步"
            : now - m.LastSync <= 25
              ? "● 同步正常"
              : "同步中断",
          m.LastSync && now - m.LastSync <= 25 ? "color:#119977" : "",
        );
        row.append(
          byDevice
            ? link(network.Label, "#/h/networks?ictp=" + network.ID)
            : link(m.Name, "#/h/deviceList?ictp=" + m.ID),
          el("code", m.IP),
          el("span", m.Owner ? "所有者" : m.Inviter ? "可邀请成员" : "成员"),
          status,
          el(
            "small",
            m.LastSync ? new Date(m.LastSync * 1000).toLocaleString() : "—",
          ),
        );
        box.append(row);
      }
    }
    box.append(
      el(
        "p",
        "时间为最近一次同步。P2P 直连状态请在客户端查看。下方为 EasyTier 原生托管记录，单独统计。",
        "font-size:12px;opacity:.78;margin:10px 0 0",
      ),
    );
    return box;
  }
  let loading = false,
    last = 0,
    previous = "";
  async function refresh() {
    const hash = location.hash,
      match = /^#\/h(?:\/(dashboard|deviceList|networks))?\/?(?:\?(.*))?$/.exec(
        hash,
      );
    const target = document.querySelector(
      "main.console-content .console-page > .page-heading",
    );
    let card = document.getElementById("ictp-networks");
    if (previous !== hash || !target || !match) {
      card?.remove();
      card = null;
      last = 0;
      previous = hash;
    }
    if (
      !match ||
      !target ||
      loading ||
      document.hidden ||
      Date.now() - last < 9500
    )
      return;
    loading = true;
    try {
      const r = await fetch("/ictp/console/networks", { cache: "no-store" });
      if (!r.ok) {
        card?.remove();
        if (hash === location.hash) last = Date.now();
        return;
      }
      const view = render(await r.json(), match[1], match[2]);
      if (!target.isConnected || hash !== location.hash) return;
      if (card?.isConnected) card.replaceWith(view);
      else target.after(view);
      last = Date.now();
    } catch {
      card?.remove();
    } finally {
      loading = false;
    }
  }
  window.addEventListener("hashchange", refresh);
  document.addEventListener("visibilitychange", refresh);
  setInterval(refresh, 700);
  refresh();
})();
