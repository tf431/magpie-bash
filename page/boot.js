// 在 magpie 桌面端（没有 web 服务地址）时，把插件页面带到本地服务页面。
// magpie web 上不跳转：页面留在 magpie 里，通过 bridge 的 asset 通道访问本地服务，
// 这样经过门户反向代理时不会因为沙盒 iframe 的跳转丢失门户登录 cookie。
(async () => {
  const bridge = window.magpie;
  if (!bridge) return;
  try {
    const current = await bridge.ready;
    if (bridge.service) return;

    const options = await bridge.options?.get?.();
    const value = Number(options?.port);
    const port = Number.isInteger(value) && value > 0 && value < 65536 ? value : 3498;

    const host = String(location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    const local = !host || host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host);
    if (!local) return;

    const query = new URLSearchParams();
    query.set("theme", current?.dark ? "dark" : "light");
    query.set("lang", String(current?.lang || "").toLowerCase().startsWith("zh") ? "zh" : "en");
    query.set("embedded", "1");
    query.set("_", String(Date.now()));
    location.replace(`http://127.0.0.1:${port}/?${query.toString()}`);
  } catch {
    // 没有桥接或旧版 magpie：app.js 会继续按本地页面处理。
  }
})();
