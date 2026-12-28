// 本地 HTTP 服务：托管 ui/ 和 /api/run（NDJSON 流式输出）。
// 跑在 magpie 的 Bun 宿主里，也能用 node serve.mjs 独立跑。
//
// 安全边界（服务能执行任意 bash，必须只让本机、本插件的页面调用）：
//   · 只监听 127.0.0.1；Host 必须是实际监听端口上的 127.0.0.1 / localhost（挡 DNS 重新绑定）。
//   · /api/run 要带每次启动随机生成的口令 x-magpie-bash-key；口令只写进交给“导航请求”的 index.html。
//   · Origin 只接受：无、字面量 null（magpie 的沙盒框架）、自身来源。
//   · 请求体、脚本、输出都有上限；超时或页面断开时结束整个进程组。

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, stat, unlink, writeFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

export const SERVICE = "magpie-bash";
export const DEFAULT_PORT = 3498;
export const KEY_HEADER = "x-magpie-bash-key";

const MAX_BODY = 512 * 1024;
const MAX_SCRIPT = 128 * 1024;
const MAX_OUTPUT = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_TIMEOUT_MS = 30 * 60 * 1000;
const KILL_GRACE_MS = 1500;

const here = fileURLToPath(new URL(".", import.meta.url));
const UI_ROOT = resolve(here, "..", "ui");
const VERSION = (() => {
  try {
    return String(JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).version || "0.0.0");
  } catch {
    return "0.0.0";
  }
})();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const JSON_TYPE = "application/json; charset=utf-8";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const fail = (status, message) => Object.assign(new Error(message), { status });
const messageOf = (error) => String(error?.message || error || "unknown error");

const PLACEHOLDER = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Bash Runner</title>
<style>body{font:14px/1.6 system-ui,sans-serif;margin:48px;color:#202220;background:#fafaf8}code{font-family:ui-monospace,monospace}</style>
</head>
<body>
<h1>Bash Runner</h1>
<p>The local service is running, but the interface files (<code>ui/index.html</code>) are not installed.</p>
<p>本地服务已启动，但界面文件（<code>ui/index.html</code>）不存在。</p>
</body>
</html>
`;

function readBody(req) {
  return new Promise((done, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const stop = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        stop(fail(413, "request body is too large"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      done(Buffer.concat(chunks));
    });
    req.on("error", (error) => stop(fail(400, `reading the request failed: ${messageOf(error)}`)));
    req.on("aborted", () => stop(fail(400, "the request was aborted")));
  });
}

function normalizeTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(Math.round(n), 1000), MAX_TIMEOUT_MS);
}

function defaultCwd() {
  return process.env.HOME || os.homedir() || process.cwd();
}

export async function startService({
  port,
  configDir: _configDir,
  log: givenLog,
  listenRetryMs = 8000,
} = {}) {
  const log = (level, message) => {
    try {
      givenLog?.(level, String(message));
    } catch {
      // 日志写不进去不影响服务。
    }
  };

  // ---- HTTP 基础 ----
  const KEY = randomBytes(24).toString("base64url");
  let actualPort = 0;
  const ORIGINS = new Set();
  const HOSTS = new Set();
  const own = (bound) => {
    actualPort = bound;
    for (const host of [`127.0.0.1:${bound}`, `localhost:${bound}`]) {
      HOSTS.add(host);
      ORIGINS.add(`http://${host}`);
    }
  };

  const hostAllowed = (req) => HOSTS.has(String(req.headers.host || "").toLowerCase());
  const originAllowed = (req) => {
    const origin = req.headers.origin;
    return origin === undefined || origin === "null" || ORIGINS.has(origin);
  };
  const corsHeaders = (req) => {
    const origin = req.headers.origin;
    const headers = { vary: "Origin" };
    if (origin === "null") headers["access-control-allow-origin"] = "null";
    else if (origin && ORIGINS.has(origin)) headers["access-control-allow-origin"] = origin;
    return headers;
  };
  const keyOk = (req) => {
    const got = Buffer.from(String(req.headers[KEY_HEADER] || ""));
    const want = Buffer.from(KEY);
    return got.length === want.length && timingSafeEqual(got, want);
  };

  const send = (req, res, status, body, { type = JSON_TYPE, cors = true, headers = {} } = {}) => {
    if (res.headersSent || res.writableEnded) return;
    const data = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body);
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(cors ? corsHeaders(req) : {}),
      ...headers,
    });
    res.end(req.method === "HEAD" ? undefined : data);
  };

  // ---- 静态文件 ----
  async function serveStatic(req, res, pathname) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return send(req, res, 405, { error: "method not allowed" }, { cors: false });
    }
    let rel;
    try {
      rel = decodeURIComponent(pathname).replace(/^\/+/, "");
    } catch {
      return send(req, res, 400, { error: "bad path" }, { cors: false });
    }
    if (!rel || rel.toLowerCase() === "index.html") rel = "index.html";
    const parts = rel.split(/[\\/]+/);
    if (rel.includes("\0") || parts.some((part) => part === ".." || part.startsWith("."))) {
      return send(req, res, 403, { error: "forbidden" }, { cors: false });
    }
    const file = resolve(UI_ROOT, rel);
    if (file !== UI_ROOT && !file.startsWith(UI_ROOT + sep)) {
      return send(req, res, 403, { error: "forbidden" }, { cors: false });
    }

    if (rel === "index.html") {
      // 注入了口令的 HTML 只交给导航；别的页面用 fetch 读不到它，也就拿不到口令。
      const mode = String(req.headers["sec-fetch-mode"] || "");
      if (mode && mode !== "navigate") {
        return send(req, res, 403, { error: "this page is only served to navigation requests" }, { cors: false });
      }
      const source = await readFile(file, "utf8").catch(() => PLACEHOLDER);
      const meta = `<meta name="magpie-bash-key" content="${KEY}">`;
      const html = /<head[^>]*>/i.test(source)
        ? source.replace(/<head[^>]*>/i, (head) => `${head}\n  ${meta}`)
        : `${meta}\n${source}`;
      const origin = `http://${String(req.headers.host).toLowerCase()}`;
      const csp = [
        "default-src 'none'",
        `script-src 'self' ${origin}`,
        `style-src 'self' ${origin}`,
        `img-src 'self' ${origin} data:`,
        `font-src 'self' ${origin}`,
        `connect-src 'self' ${origin}`,
        "base-uri 'none'",
        "form-action 'none'",
      ].join("; ");
      return send(req, res, 200, html, {
        type: MIME[".html"],
        cors: false,
        headers: { "content-security-policy": csp, "referrer-policy": "no-referrer" },
      });
    }

    const info = await stat(file).catch(() => null);
    if (!info || !info.isFile()) {
      return send(req, res, 404, "not found", { type: MIME[".txt"], cors: false });
    }
    const data = await readFile(file);
    // 沙盒框架的 Origin 是 null，静态文件也要回显 CORS 头。
    return send(req, res, 200, data, {
      type: MIME[extname(file).toLowerCase()] || "application/octet-stream",
    });
  }

  // ---- 执行 bash ----
  async function handleRun(req, res) {
    if (req.method !== "POST") return send(req, res, 405, { error: "method not allowed" });

    let body;
    try {
      const raw = await readBody(req);
      body = JSON.parse(raw.toString("utf8") || "{}");
    } catch (error) {
      return send(req, res, error?.status || 400, { error: error?.status ? messageOf(error) : "invalid JSON body" });
    }

    const script = typeof body?.script === "string" ? body.script : "";
    if (!script.trim()) return send(req, res, 400, { error: "script is required" });
    if (Buffer.byteLength(script, "utf8") > MAX_SCRIPT) {
      return send(req, res, 413, { error: "script is too large" });
    }
    const timeoutMs = normalizeTimeout(body?.timeoutMs);

    // 从这里开始是流式响应。
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-accel-buffering": "no",
      ...corsHeaders(req),
    });

    const startedAt = Date.now();
    let finalized = false;
    let responseEnded = false;
    let child = null;
    let childExited = false;
    let killReason = null; // "timeout" | "aborted" | "output"
    let killRequested = false;
    let spawnError = null;
    let truncated = false;
    let totalBytes = 0;
    let timer = null;
    let clientGone = false;
    let tmpFile = null;

    const write = (event) => {
      if (responseEnded || res.writableEnded || res.destroyed) return;
      try {
        res.write(`${JSON.stringify(event)}\n`);
      } catch {
        responseEnded = true;
      }
    };

    const cleanupTmp = () => {
      if (!tmpFile) return;
      const file = tmpFile;
      tmpFile = null;
      unlink(file).catch(() => {});
    };

    const finalize = (code, signal) => {
      if (finalized) return;
      finalized = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      write({
        type: "exit",
        code: typeof code === "number" ? code : null,
        signal: signal || null,
        durationMs: Date.now() - startedAt,
        timedOut: killReason === "timeout",
        stopped: killReason === "aborted",
        truncated,
        ...(spawnError ? { error: messageOf(spawnError) } : {}),
      });
      responseEnded = true;
      try {
        res.end();
      } catch {
        // 连接已经没了。
      }
      cleanupTmp();
    };

    const killTree = (reason) => {
      if (killReason === null) killReason = reason;
      if (killRequested || !child || childExited) return;
      killRequested = true;
      const pid = child.pid;
      if (!pid) return;
      const term = () => {
        try {
          process.kill(process.platform === "win32" ? pid : -pid, "SIGTERM");
        } catch {
          try {
            child.kill("SIGTERM");
          } catch {
            // 进程已经走了。
          }
        }
      };
      const force = () => {
        if (finalized || childExited) return;
        try {
          process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // 进程已经走了。
          }
        }
      };
      term();
      const forceTimer = setTimeout(force, KILL_GRACE_MS);
      forceTimer.unref?.();
    };

    const onClientGone = () => {
      if (finalized) return;
      clientGone = true;
      killTree("aborted");
    };
    req.on("aborted", onClientGone);
    res.on("close", () => {
      if (!finalized) onClientGone();
    });

    timer = setTimeout(() => killTree("timeout"), timeoutMs);
    timer.unref?.();

    // 把脚本写到 0600 的临时文件里，再让 bash 执行它：
    // 不受命令行参数长度限制，脚本里的 read 也不会读到脚本自身。
    try {
      tmpFile = join(os.tmpdir(), `magpie-bash-${process.pid}-${randomBytes(6).toString("hex")}.sh`);
      await writeFile(tmpFile, script.endsWith("\n") ? script : `${script}\n`, { mode: 0o600 });
    } catch (error) {
      spawnError = error;
      finalize(null, null);
      return;
    }
    if (finalized) {
      cleanupTmp();
      return;
    }
    if (clientGone) {
      finalize(null, null);
      return;
    }

    try {
      child = spawn(process.env.BASH || "bash", ["-l", tmpFile], {
        cwd: defaultCwd(),
        env: {
          ...process.env,
          PAGER: process.env.PAGER || "cat",
          GIT_PAGER: process.env.GIT_PAGER || "cat",
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (error) {
      spawnError = error;
      finalize(null, null);
      return;
    }

    child.on("error", (error) => {
      spawnError = error;
      if (!child?.pid) finalize(null, null);
    });
    child.on("close", (code, signal) => {
      childExited = true;
      finalize(code, signal);
    });

    const handleChunk = (stream) => (text) => {
      if (finalized || truncated) return;
      const bytes = Buffer.byteLength(text, "utf8");
      if (totalBytes + bytes > MAX_OUTPUT) {
        const room = MAX_OUTPUT - totalBytes;
        if (room > 0) {
          const buf = Buffer.from(text, "utf8");
          const part = buf.subarray(0, room).toString("utf8");
          totalBytes += Buffer.byteLength(part, "utf8");
          if (part) write({ type: stream, data: part });
        }
        truncated = true;
        write({ type: "notice", message: "输出过多，已截断并停止执行。 / Output limit reached; stopped." });
        killTree("output");
        return;
      }
      totalBytes += bytes;
      write({ type: stream, data: text });
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", handleChunk("stdout"));
    child.stderr.on("data", handleChunk("stderr"));
  }

  async function handle(req, res) {
    res.on("error", () => {});
    try {
      if (!hostAllowed(req)) return send(req, res, 403, { error: "invalid host" }, { cors: false });
      if (!originAllowed(req)) {
        return send(req, res, 403, { error: "cross-origin requests are not allowed" }, { cors: false });
      }
      const url = new URL(req.url || "/", `http://127.0.0.1:${actualPort}`);
      const pathname = url.pathname;
      const isApi = pathname === "/api" || pathname.startsWith("/api/");

      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          ...corsHeaders(req),
          "access-control-allow-methods": "GET,POST,OPTIONS",
          "access-control-allow-headers": `content-type, ${KEY_HEADER}`,
          "access-control-max-age": "86400",
          "cache-control": "no-store",
        });
        return res.end();
      }

      if (pathname === "/api/ping") {
        return send(req, res, 200, { ok: true, service: SERVICE, version: VERSION, port: actualPort });
      }

      if (!isApi) return await serveStatic(req, res, pathname);

      if (!keyOk(req)) {
        return send(req, res, 401, { error: `unauthorized: send the ${KEY_HEADER} header` });
      }
      if (pathname === "/api/run") return await handleRun(req, res);
      return send(req, res, 404, { error: "not found" });
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
      if (status >= 500) log("error", `${req.method} ${String(req.url).split("?")[0]} failed: ${messageOf(error)}`);
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // 连接已经没了。
        }
        return undefined;
      }
      return send(req, res, status, { error: messageOf(error) });
    }
  }

  const server = createServer(handle);

  let wanted = DEFAULT_PORT;
  if (port !== undefined && port !== null && port !== "") {
    const value = Number(port);
    if (Number.isInteger(value) && value > 0 && value < 65536) wanted = value;
  }

  async function listenWithRetry() {
    const deadline = Date.now() + Math.max(0, Number(listenRetryMs) || 0);
    let lastError = null;
    while (true) {
      try {
        await new Promise((done, reject) => {
          const onError = (error) => {
            server.off("listening", onListening);
            reject(error);
          };
          const onListening = () => {
            server.off("error", onError);
            done();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen(wanted, "127.0.0.1");
        });
        own(server.address().port);
        return;
      } catch (error) {
        lastError = error;
        if (error?.code === "EADDRINUSE" && Date.now() < deadline) {
          await sleep(200);
          continue;
        }
        throw lastError;
      }
    }
  }

  let closed = false;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    if (!server.listening) return;
    await new Promise((done) => {
      server.close(() => done());
      try {
        server.closeAllConnections?.();
      } catch {
        // 老运行时没有这个方法。
      }
    });
  };

  try {
    await listenWithRetry();
  } catch (error) {
    await shutdown();
    throw error;
  }

  log("info", `listening on http://127.0.0.1:${actualPort}/`);
  return {
    get port() {
      return actualPort;
    },
    get url() {
      return `http://127.0.0.1:${actualPort}/`;
    },
    close: shutdown,
    // 只给测试用。
    key: KEY,
    keyHeader: KEY_HEADER,
  };
}
