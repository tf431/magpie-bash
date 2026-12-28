const KEY_HEADER = "x-magpie-bash-key";
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;

const $ = (id) => document.getElementById(id);
const textarea = $("script");
const runBtn = $("run");
const stopBtn = $("stop");
const clearBtn = $("clear");
const statusEl = $("status");
const metaEl = $("meta");
const outputEl = $("output");
const titleEl = $("title");
const subtitleEl = $("subtitle");
const scriptLabelEl = $("script-label");
const shortcutHintEl = $("shortcut-hint");
const outputLabelEl = $("output-label");

const query = new URLSearchParams(location.search);

const words = {
  zh: {
    title: "Bash 脚本",
    subtitle: "输入 bash 脚本，点击执行并查看输出",
    scriptLabel: "脚本",
    shortcutHint: "⌘ / Ctrl + Enter 执行 · Esc 停止",
    run: "执行",
    stop: "停止",
    clear: "清空",
    outputLabel: "输出",
    placeholder: 'echo "hello, magpie"\npwd\nls -la',
    outputPlaceholder: "执行结果会显示在这里…",
    running: "正在执行…",
    exitOk: "执行成功 (exit 0)",
    exitCode: (code) => `退出码 ${code}`,
    signal: (sig) => `被信号 ${sig} 结束`,
    timedOut: "执行超时，已停止",
    stopped: "已停止",
    truncated: "输出过多，已截断",
    failed: "执行失败",
    empty: "请先输入要执行的 bash 脚本",
    ended: "执行结束，但没有收到退出状态",
    exitLabel: "退出码",
    unknownError: "未知错误",
  },
  en: {
    title: "Bash Runner",
    subtitle: "Write a bash script, run it, and see the output live",
    scriptLabel: "Script",
    shortcutHint: "⌘ / Ctrl + Enter to run · Esc to stop",
    run: "Run",
    stop: "Stop",
    clear: "Clear",
    outputLabel: "Output",
    placeholder: 'echo "hello, magpie"\npwd\nls -la',
    outputPlaceholder: "The output will appear here…",
    running: "Running…",
    exitOk: "Success (exit 0)",
    exitCode: (code) => `exit ${code}`,
    signal: (sig) => `stopped by signal ${sig}`,
    timedOut: "Timed out and stopped",
    stopped: "Stopped",
    truncated: "Output truncated",
    failed: "Failed",
    empty: "Enter a bash script first",
    ended: "The run ended without an exit status",
    exitLabel: "exit",
    unknownError: "unknown error",
  },
};

const pickLang = (value) => (String(value || "").toLowerCase().startsWith("zh") ? "zh" : "en");
const lang = pickLang(query.get("lang") || navigator.language || "zh");
const t = words[lang];

function readKey() {
  let key = "";
  for (const meta of document.querySelectorAll('meta[name="magpie-bash-key"]')) {
    const value = meta.getAttribute("content") || "";
    if (value) key = value;
  }
  return key;
}

const KEY = readKey();
const API_BASE = new URL("api/", document.baseURI);

function applyTheme() {
  const asked = String(query.get("theme") || "").toLowerCase();
  const dark = asked === "dark" || asked === "light"
    ? asked === "dark"
    : window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}

function applyLanguage() {
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  document.title = t.title;
  titleEl.textContent = t.title;
  subtitleEl.textContent = t.subtitle;
  scriptLabelEl.textContent = t.scriptLabel;
  shortcutHintEl.textContent = t.shortcutHint;
  runBtn.textContent = t.run;
  stopBtn.textContent = t.stop;
  clearBtn.textContent = t.clear;
  outputLabelEl.textContent = t.outputLabel;
  textarea.placeholder = t.placeholder;
  outputEl.dataset.placeholder = t.outputPlaceholder;
}

function setStatus(text, kind = "") {
  statusEl.textContent = text;
  statusEl.className = `status${kind ? ` ${kind}` : ""}`;
  statusEl.title = text;
}

function setMeta(text) {
  metaEl.textContent = text;
  metaEl.title = text;
}

function formatDuration(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.round((value % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

function cleanOutput(text) {
  return String(text).replace(ANSI_RE, "");
}

let stickToBottom = true;
outputEl.addEventListener("scroll", () => {
  stickToBottom = outputEl.scrollHeight - outputEl.scrollTop - outputEl.clientHeight < 40;
});

function appendOutput(kind, text) {
  const value = cleanOutput(text);
  if (!value) return;
  const span = document.createElement("span");
  if (kind && kind !== "stdout") span.className = kind;
  span.textContent = value;
  outputEl.appendChild(span);
  if (stickToBottom) outputEl.scrollTop = outputEl.scrollHeight;
}

function clearOutput() {
  outputEl.textContent = "";
  setMeta("");
  stickToBottom = true;
}

let running = false;
let controller = null;

function setRunningState(value) {
  running = value;
  runBtn.disabled = value;
  stopBtn.hidden = !value;
  stopBtn.disabled = !value;
  clearBtn.disabled = false;
}

function handleEvent(event) {
  if (!event || typeof event !== "object") return;
  switch (event.type) {
    case "stdout":
      appendOutput("stdout", event.data || "");
      break;
    case "stderr":
      appendOutput("stderr", event.data || "");
      break;
    case "notice":
      appendOutput("notice", `\n${event.message || ""}\n`);
      break;
    case "error":
      appendOutput("stderr", `\n${event.message || t.unknownError}\n`);
      break;
    case "exit": {
      const code = typeof event.code === "number" ? event.code : null;
      const ok = code === 0 && !event.timedOut && !event.stopped && !event.truncated && !event.error;
      const parts = [];
      if (event.timedOut) parts.push(t.timedOut);
      else if (event.stopped) parts.push(t.stopped);
      else if (code === 0) parts.push(t.exitOk);
      else if (code !== null) parts.push(t.exitCode(code));
      else if (event.signal) parts.push(t.signal(event.signal));
      else parts.push(t.ended);
      if (event.truncated) parts.push(t.truncated);
      parts.push(formatDuration(event.durationMs));
      if (event.error) parts.push(event.error);
      const kind = ok ? "success" : (event.stopped || event.timedOut ? "stopped" : "error");
      setStatus(parts.join(" · "), kind);
      setMeta(`${t.exitLabel}: ${code !== null ? code : (event.signal || "—")} · ${formatDuration(event.durationMs)}`);
      break;
    }
    default:
      break;
  }
}

async function runScript() {
  if (running) return;
  const script = textarea.value;
  if (!script.trim()) {
    setStatus(t.empty, "error");
    textarea.focus();
    return;
  }
  if (!KEY) {
    setStatus(`${t.failed}: missing ${KEY_HEADER}`, "error");
    return;
  }

  clearOutput();
  setRunningState(true);
  controller = new AbortController();
  setStatus(t.running, "running");
  setMeta(t.running);

  let gotExit = false;
  try {
    const response = await fetch(new URL("run", API_BASE), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [KEY_HEADER]: KEY,
      },
      body: JSON.stringify({ script }),
      signal: controller.signal,
      cache: "no-store",
    });

    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const data = await response.json();
        if (data?.error) message = data.error;
      } catch {
        // 保留 HTTP 状态码。
      }
      throw new Error(message);
    }
    if (!response.body) throw new Error(t.ended);

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let event;
      try {
        event = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (event?.type === "exit") gotExit = true;
      handleEvent(event);
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let at;
      while ((at = buffer.indexOf("\n")) >= 0) {
        handleLine(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer) handleLine(buffer);
    if (!gotExit) {
      setStatus(t.ended, "error");
      setMeta("");
    }
  } catch (error) {
    setMeta("");
    if (error?.name === "AbortError") {
      setStatus(t.stopped, "stopped");
    } else {
      setStatus(`${t.failed}: ${error?.message || t.unknownError}`, "error");
    }
  } finally {
    controller = null;
    setRunningState(false);
  }
}

function stopScript() {
  if (running) controller?.abort();
}

runBtn.addEventListener("click", runScript);
stopBtn.addEventListener("click", stopScript);
clearBtn.addEventListener("click", () => {
  clearOutput();
  if (!running) setStatus("");
});

textarea.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
    event.preventDefault();
    runScript();
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && running) {
    event.preventDefault();
    stopScript();
  }
});

// 沙盒框架里可能没有 storage，读写失败就当作没有。
try {
  const saved = sessionStorage.getItem("magpie-bash-script");
  if (saved) textarea.value = saved;
} catch {
  // 忽略。
}
textarea.addEventListener("input", () => {
  try {
    sessionStorage.setItem("magpie-bash-script", textarea.value);
  } catch {
    // 忽略。
  }
});

applyTheme();
applyLanguage();
if (query.get("theme") !== "dark" && query.get("theme") !== "light") {
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", applyTheme);
}
