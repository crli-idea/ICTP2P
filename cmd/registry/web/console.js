"use strict";
const $ = (s) => document.querySelector(s),
  routes = { home: "总览", deviceList: "设备列表", networks: "虚拟网络" };
const icons = { home: "home", deviceList: "pc", networks: "mesh" };
let data,
  editing,
  request = 0;
function el(tag, cls, ...children) {
  const x = document.createElement(tag);
  if (cls) x.className = cls;
  x.append(...children);
  return x;
}
function icon(name) {
  const x = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(x.namespaceURI, "use");
  use.setAttribute("href", "#" + name);
  x.append(use);
  x.setAttribute("class", "icon");
  x.setAttribute("aria-hidden", "true");
  return x;
}
function link(route, id, title, cls = "") {
  const x = el("a", cls, title);
  x.href =
    "#/h" +
    (route === "home" ? "" : "/" + route) +
    (id ? "?ictp=" + encodeURIComponent(id) : "");
  return x;
}
const fresh = (m) => m.LastSync > 0 && data.now - m.LastSync <= 25;
function time(t) {
  return new Date(t * 1000).toLocaleString("sv-SE", { hour12: false });
}
function state(m) {
  const ok = fresh(m);
  return el(
    "span",
    "status" + (ok ? " good" : ""),
    ok ? "同步正常" : m.LastSync ? "同步中断" : "等待同步",
  );
}
function device(m) {
  const a = link("deviceList", m.ID, m.Name, "device");
  a.prepend(el("span", "symbol", icon("pc")));
  a.title = m.ID;
  return a;
}
function memberRow(m, n, selected) {
  const who = el("div", "who", device(m));
  if (selected) who.append(el("small", "selected", "当前设备"));
  return [
    who,
    link("networks", n.ID, n.Label),
    el("code", "", m.IP),
    m.Owner ? "所有者" : m.Inviter ? "可邀请成员" : "成员",
    state(m),
    m.LastSync ? time(m.LastSync) : "—",
  ];
}
function table(rows) {
  const t = el("table");
  const names = [
    "设备名称",
    "所属网络",
    "虚拟 IP",
    "角色",
    "同步状态",
    "最近同步",
  ];
  t.append(el("thead", "", el("tr", "", ...names.map((n) => el("th", "", n)))));
  const body = el("tbody");
  for (const row of rows) {
    const cells = row.map((value, i) => {
      const td = el("td", "", value);
      td.dataset.name = names[i];
      return td;
    });
    body.append(
      el("tr", cells[0].querySelector(".selected") ? "current" : "", ...cells),
    );
  }
  t.append(body);
  return el("div", "table-wrap", t);
}
function network(n, selected) {
  const title = link("networks", n.ID, n.Label, "netname");
  title.title = n.ID;
  const edit = el("button", "edit", icon("edit"), "重命名");
  edit.onclick = () => {
    editing = n;
    $("#editname input").value = n.Label;
    $("#editname .error").textContent = "";
    $("#rename").showModal();
    $("#editname input").select();
  };
  const head = el(
    "div",
    "nethead",
    el("span", "symbol mesh", icon("mesh")),
    el(
      "div",
      "",
      title,
      el("div", "meta", n.Subnet + "　·　" + n.Members.length + " 台设备"),
    ),
    edit,
  );
  return el(
    "section",
    "panel",
    head,
    table(n.Members.map((m) => memberRow(m, n, m.ID === selected))),
  );
}
function render() {
  if (!data) return;
  const [path, q] = location.hash.split("?"),
    page = path.split("/")[2] || "home",
    route = Object.hasOwn(routes, page) ? page : "home",
    id = new URLSearchParams(q).get("ictp");
  const nets = data.networks,
    all = nets.flatMap((n) => n.Members.map((m) => ({ n, m }))),
    devices = new Map(all.map(({ m }) => [m.ID, m]));
  const nav = $("#nav");
  nav.replaceChildren();
  for (const [k, label] of Object.entries(routes)) {
    const a = link(k, null, label, route === k ? "active" : "");
    a.prepend(icon(icons[k]));
    if (k !== "home")
      a.append(
        el(
          "span",
          "count",
          String(k === "deviceList" ? devices.size : nets.length),
        ),
      );
    nav.append(a);
  }
  if (nets.length) nav.append(el("small", "caption", "我的网络"));
  for (const n of nets) {
    const a = link(
      "networks",
      n.ID,
      n.Label,
      "sub" + (route === "networks" && n.ID === id ? " active" : ""),
    );
    a.prepend(icon("mesh"));
    a.title = n.Subnet;
    a.append(el("span", "count", String(n.Members.length)));
    nav.append(a);
  }
  const root = $("#view");
  root.replaceChildren();
  const chosen =
    route === "deviceList" ? devices.get(id) : nets.find((n) => n.ID === id);
  if (id) root.append(link(route, null, "← 返回" + routes[route], "back"));
  if (id && !chosen) {
    root.append(
      el("h1", "", "未找到这条记录"),
      el("p", "", "请返回列表检查设备或网络是否已被移除。"),
    );
    return;
  }
  const heading = chosen?.Name || chosen?.Label || routes[route];
  document.title = heading + " · ICTP2P";
  root.append(el("h1", "", heading));
  const shown = nets.filter(
    (n) =>
      !id ||
      n.ID === id ||
      (route === "deviceList" && n.Members.some((m) => m.ID === id)),
  );
  if (route === "home") {
    const synced = new Set(all.filter(({ m }) => fresh(m)).map(({ m }) => m.ID))
      .size;
    const stats = el("div", "stats");
    for (const [label, val, target] of [
      ["虚拟网络", nets.length, "networks"],
      ["登记设备", devices.size, "deviceList"],
      ["近期同步", synced, "deviceList"],
    ]) {
      const a = link(target, null, el("span", "", label));
      a.append(el("strong", "", String(val)));
      stats.append(a);
    }
    root.append(stats, el("h2", "heading", "网络成员"));
  } else if (route === "deviceList" && id) {
    root.append(
      el(
        "div",
        "identity",
        state(chosen),
        el("span", "", `已加入 ${shown.length} 个网络`),
        el("code", "", chosen.ID),
      ),
      el("h2", "heading", "所属网络与同网设备"),
    );
  } else if (route === "deviceList") {
    root.append(
      el(
        "p",
        "lead",
        `${devices.size} 台设备，${all.length} 条网络成员记录。点击设备名称查看同网成员。`,
      ),
    );
  } else if (id)
    root.append(
      el("div", "identity", el("span", "", "网络 ID"), el("code", "", id)),
    );
  if (!shown.length)
    root.append(
      el(
        "section",
        "panel empty",
        "暂无网络，请在 ICTP2P 客户端创建网络并邀请设备。",
      ),
    );
  else if (route === "deviceList" && !id) {
    const rows = all.map(({ n, m }) => memberRow(m, n, false));
    root.append(el("section", "panel", table(rows)));
  } else
    for (const n of shown)
      root.append(network(n, route === "deviceList" ? id : null));
  root.append(
    el(
      "p",
      "note",
      "同步正常表示设备在最近 25 秒内联系过服务器。P2P 直连、延迟和插件权限请在客户端查看。",
    ),
  );
  $("#fresh").textContent = "更新于 " + time(data.now).slice(-8);
}
function signOut() {
  data = null;
  request++;
  $("#rename").close();
  $("#shell").hidden = true;
  $("#view").replaceChildren();
  $("#nav").replaceChildren();
  $("#auth input[type=password]").value = "";
  $("#login").hidden = false;
}
async function api(path, body) {
  const r = await fetch(path, {
    cache: "no-store",
    redirect: "error",
    ...(body
      ? {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-ICTP-Console": "1",
          },
          body: JSON.stringify(body),
        }
      : {}),
  });
  const result = await r.json().catch(() => null);
  if (!r.ok || !result) {
    if (r.status === 403) signOut();
    throw Error(
      result?.error ||
        (r.status === 429
          ? "请求过多，请稍后再试"
          : "服务暂时不可用，请稍后重试。"),
    );
  }
  return result;
}
async function refresh() {
  const seq = ++request;
  try {
    const x = await api("/ictp/console/networks");
    if (seq !== request) return;
    data = x;
    $("#login").hidden = true;
    $("#shell").hidden = false;
    $("#error").textContent = "";
    render();
  } catch (e) {
    if (seq === request) {
      if (!data) signOut();
      else $("#view").replaceChildren();
      $(data ? "#error" : "#auth .error").textContent = e.message;
    }
  }
}
$("#auth").onsubmit = async (e) => {
  e.preventDefault();
  const btn = $("#auth button");
  btn.disabled = true;
  try {
    await api("/api/v1/auth/login", Object.fromEntries(new FormData(e.target)));
    $("#auth input[type=password]").value = "";
    $("#auth .error").textContent = "";
    await refresh();
  } catch (e) {
    $("#auth .error").textContent = e.message;
  } finally {
    btn.disabled = false;
  }
};
$("#editname").onsubmit = async (e) => {
  e.preventDefault();
  const n = editing;
  try {
    const result = await api("/ictp/console/rename", {
      network: n.ID,
      label: $("#editname input").value,
      revision: n.Revision,
    });
    request++;
    data = result;
    $("#rename").close();
    render();
  } catch (e) {
    $("#editname .error").textContent = e.message;
  }
};
$("#cancel").onclick = () => $("#rename").close();
$("#logout").onclick = async () => {
  try {
    await api("/ictp/console/logout", {});
    signOut();
  } catch (e) {
    $("#error").textContent = e.message;
  }
};
$("#reload").onclick = refresh;
window.onhashchange = () => {
  if (data) {
    render();
    window.scrollTo(0, 0);
  }
};
setInterval(() => {
  if (data && !document.hidden && !$("#rename").open) refresh();
}, 10000);
document.onvisibilitychange = () => {
  if (!document.hidden && data) refresh();
};
refresh();
