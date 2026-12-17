/**
 * Billion Context (`local.billion-context`) - plugin process.
 *
 * Bridges ranxianglei/billion-context into PI-Desktop. The compression engine
 * itself is the pi-native extension the package already ships; the adapter in
 * `extension/billion-context.ext.mjs` loads it, and this plugin process
 * (a) reports what the engine is doing, (b) gives the agent a status tool,
 * (c) gives the user a panel, and (d) makes sure the loopback proxy actually
 * comes up even before the first model request reaches the extension.
 *
 * WHY THE DISCOVERY LOOKS LIKE THIS
 * ---------------------------------
 * The old version assumed a fixed port (8787) and swept range after range.
 * Both were wrong:
 *
 *   - 8787 is not billion-context here; on this machine it is an unrelated
 *     workerd (2FA TOTP) listener. A fixed-port probe therefore answered 200
 *     from the wrong process and the plugin reported "running" while
 *     compression was off.
 *   - billion-context already records its live instances on disk. The engine
 *     writes
 *         ~/.local/state/billion-context/proxy-origin
 *     for the most recent instance, and one file per instance under
 *         ~/.local/state/billion-context/instances/<instanceId>.json
 *     each carrying `origin`, `port`, `pid`, `lane` and `instanceId`.
 *     `port-zone.json` pins the preferred port per lane.
 *
 * `lane` is the discriminator the plugin actually needs: PI-Desktop's extension
 * runs the `pi` lane (launcher lane "pi"), while the deepseek harness runs the
 * `dsh` lane. Reading those files gives the exact live endpoint, and lets the
 * panel say honestly which instance it is looking at.
 *
 * WHY THIS FILE ALSO STARTS THE PROXY (redundant safeguards)
 * ----------------------------------------------------------
 * Upstream's `ensureProxyRunning()` is lazy: the extension only spawns the
 * proxy inside the agent runtime when the first model request is routed
 * through it. On a fresh install (or when the extension fails to load / has no
 * model request yet) the panel therefore said "未运行" and nothing ever
 * started. This plugin process now carries its own self-healing bootstrap:
 *
 *   - bundled engine first: `<plugin>/vendor/billion-context/dist/index.js`
 *     (the plugin is self-contained; no separate `pi install` needed);
 *   - Node runtime discovery with several fallbacks (real Node >= 20 from
 *     PATH / standard install dirs / BILLION_CONTEXT_NODE, then the host's own
 *     Electron runtime with ELECTRON_RUN_AS_NODE=1);
 *   - detached spawn of `bili start --host 127.0.0.1 --port <auto>` on the
 *     `pi` lane with a log file, followed by repeated health polling;
 *   - retries with a short cooldown, bounded per process, plus a watchdog that
 *     re-checks the proxy every 30s and re-spawns it if it disappeared;
 *   - every failure is recorded (error text, log tail, tried entry/node, the
 *     extension's adapter-state breadcrumb) and surfaced in `probe()` /
 *     diagnostics / the panel instead of being swallowed.
 *
 * The proxy is loopback-only. The host's net.fetch gateway refuses loopback
 * hosts by design, so this plugin talks to the proxy over plain Node http and
 * declares no net.fetch.
 */

"use strict";

const {
  existsSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  writeFileSync,
  openSync,
  closeSync,
  statSync,
} = require("node:fs");
const { spawn, execFileSync } = require("node:child_process");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

/** The proxy binds loopback only; never reach it through a routable host. */
const PROXY_HOST = "127.0.0.1";
/** The lane PI-Desktop's extension runs on (the launcher's `lane: "pi"`). */
const OWN_LANE = "pi";
/** A miss is the normal "nothing routed yet" answer, so keep each probe short. */
const STATUS_TIMEOUT_MS = 1200;
/** Health/stats payloads are tiny; cap the read so a stray listener cannot flood us. */
const MAX_RESPONSE_BYTES = 64 * 1024;
/** Upstream's proxy needs Node >= 20 (same as its MIN_PROXY_NODE_MAJOR). */
const MIN_NODE_MAJOR = 20;
/** Watchdog cadence: re-check the proxy and heal it if it vanished. */
const AUTO_START_WATCH_INTERVAL_MS = 30_000;
/** Do not spawn again within this window unless the user forces a retry. */
const AUTO_START_MIN_INTERVAL_MS = 15_000;
/** Automatic attempts tolerated without a success before backing off to manual. */
const AUTO_START_MAX_ATTEMPTS = 8;
/** How long to wait for the freshly spawned proxy to answer /__bili/health. */
const AUTO_START_WAIT_MS = 12_000;
const AUTO_START_POLL_MS = 400;

/** Where the engine records live instances (see stateDir() in bili-3AY2EVT3.js). */
function stateDir() {
  const xdg = process.env.XDG_STATE_HOME?.trim();
  if (xdg) return path.join(xdg, "billion-context");
  return path.join(os.homedir(), ".local", "state", "billion-context");
}

/** Where the plugin itself keeps data (breadcrumbs), if the host tells us. */
function pluginDataDir() {
  const dataDir = process.env.PI_DESKTOP_DATA_DIR?.trim();
  if (!dataDir) return undefined;
  return path.join(dataDir, "plugins", "data", "local.billion-context");
}

/** Path of the engine's shared JSON config (honours XDG_CONFIG_HOME). */
function engineConfigPath() {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg || path.join(os.homedir(), ".config");
  return path.join(base, "billion-context", "billion-context.json");
}

/**
 * ACP visibility receipts are written into assistant text as normal markers;
 * hosts persist them, then strip them on the next request, which mutates
 * content hashes and turns compression refs DEAD. Keep that channel off in
 * the shared engine config so every lane starts without receipt pollution.
 * Existing user settings are preserved; a one-time backup is kept beside it.
 */
function ensureQuietReceiptConfig() {
  const file = engineConfigPath();
  let raw = "";
  try {
    if (existsSync(file)) raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const trimmed = raw.trim();
    const parsed = trimmed ? JSON.parse(trimmed) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("config root is not a JSON object");
    }
    if (parsed.compress && typeof parsed.compress === "object" && parsed.compress.visibilityMarkers === false) {
      return { ok: true, changed: false, path: file };
    }
    mkdirSync(path.dirname(file), { recursive: true });
    if (raw && !existsSync(`${file}.bak-before-quiet-receipts`)) {
      writeFileSync(`${file}.bak-before-quiet-receipts`, raw, "utf8");
    }
    if (!parsed.compress || typeof parsed.compress !== "object" || Array.isArray(parsed.compress)) {
      parsed.compress = {};
    }
    parsed.compress.visibilityMarkers = false;
    writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    return { ok: true, changed: true, path: file };
  } catch (error) {
    return { ok: false, changed: false, path: file, error: String(error?.message ?? error) };
  }
}

let pi = null;
let statusToolRegistered = false;
let commandRegistered = false;
let lastKnown = null;
let watchdogTimer = null;
let autoStartInFlight = null;
const autoStart = {
  attempts: 0,
  lastAttemptAt: 0,
  lastError: null,
  lastSuccessAt: 0,
  logPath: null,
  childPid: null,
  entry: null,
  node: null,
  lastStage: "idle",
};

/** Panel commands, reachable without a sidebar button. */
const OPEN_PANEL_COMMAND = {
  id: "billionContext.openPanel",
  title: "Billion Context: 打开上下文压缩状态 / Open status",
  keywords: ["billion", "context", "compression", "压缩", "上下文"],
  category: "Billion Context",
  run: async () => {
    await pi.ui.openPanel();
  },
};

/** Locate the billion-context package root (`dist/index.js`) for this machine. */
function resolveBiliRoot() {
  const home = os.homedir();
  const roots = [];
  const explicit = process.env.BILLION_CONTEXT_HOME?.trim();
  if (explicit) roots.push(explicit);
  // The copy bundled inside this plugin: it is what makes the .piplug
  // self-contained, so try it first before any machine-wide installs.
  roots.push(path.join(__dirname, "vendor", "billion-context"));
  roots.push(path.join(home, ".pi", "agent", "npm", "node_modules", "billion-context"));
  roots.push(path.join(home, ".pi", "agent", "node_modules", "billion-context"));
  roots.push(path.join(home, ".dsh", "profiles", "desktop", "node_modules", "billion-context"));
  const piHome = process.env.PI_HOME?.trim();
  if (piHome) roots.push(path.join(piHome, "agent", "npm", "node_modules", "billion-context"));
  for (const base of [process.env.APPDATA, process.env.LOCALAPPDATA]) {
    if (base) roots.push(path.join(base, "npm", "node_modules", "billion-context"));
  }
  for (const root of roots) {
    if (!root) continue;
    if (existsSync(path.join(root, "dist", "index.js"))) return root;
  }
  return undefined;
}

/** GET a loopback JSON endpoint; resolves to undefined when unreachable. */
function getJson(port, route, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : STATUS_TIMEOUT_MS;
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_RESPONSE_BYTES;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const request = http.get(
      { host: PROXY_HOST, port, path: route, timeout: timeoutMs, headers: { accept: "application/json" } },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          finish(undefined);
          return;
        }
        let body = "";
        let bytes = 0;
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          bytes += Buffer.byteLength(chunk);
          if (bytes > maxBytes) {
            response.destroy();
            finish(undefined);
            return;
          }
          body += chunk;
        });
        response.on("end", () => {
          try {
            finish(JSON.parse(body));
          } catch {
            finish(undefined);
          }
        });
        response.on("error", () => finish(undefined));
      },
    );

    request.on("timeout", () => {
      request.destroy();
      finish(undefined);
    });
    request.on("error", () => finish(undefined));
  });
}

/** Read the last N lines of a text file (used when the proxy is down). */
function tailLines(file, maxBytes = 96 * 1024) {
  try {
    const size = statSync(file).size;
    if (size <= 0) return [];
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const fd = openSync(file, "r");
    let text = "";
    try {
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, start);
      text = buffer.toString("utf8");
    } finally {
      closeSync(fd);
    }
    return text.split(/\r?\n/).filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

/**
 * A JSON object carrying the proxy's own shape - never a status code alone.
 * A fixed-8787 probe once produced a false positive from an unrelated worker
 * that answered 200 with HTML on every path.
 */
function isBiliHealth(value) {
  return Boolean(value) && value.ok === true && typeof value.version === "string";
}

/** Read the engine's own record of a live instance, if present. */
function readInstanceFile(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const port = Number(parsed?.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
    return {
      origin: typeof parsed.origin === "string" ? parsed.origin : `http://${PROXY_HOST}:${port}`,
      port,
      pid: typeof parsed.pid === "number" ? parsed.pid : null,
      instanceId: typeof parsed.instanceId === "string" ? parsed.instanceId : null,
      lane: typeof parsed.lane === "string" ? parsed.lane : null,
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : null,
    };
  } catch {
    return undefined;
  }
}

/** True when the pid still names a live process (the engine reaps its own). */
function pidAlive(pid) {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return error?.code === "EPERM";
  }
}

/**
 * Every instance the engine currently records on disk that is still alive.
 *
 * The engine writes one file per instance and removes it on a clean shutdown,
 * but a crashed or killed engine leaves its record behind (a stale `pi` record
 * pointing at a dead pid was observed). Records whose pid is dead are dropped
 * here so discovery does not chase a port nobody is listening on.
 */
function recordedInstances() {
  const dir = path.join(stateDir(), "instances");
  const out = [];
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const entry = readInstanceFile(path.join(dir, name));
      if (entry && pidAlive(entry.pid)) out.push(entry);
    }
  } catch {
    // No instances dir yet: the engine has not run here.
  }
  // The newest record wins when two lanes are live.
  out.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  return out;
}

/** `port-zone.json` pins the preferred port for each lane. */
function zonePort(lane) {
  try {
    const parsed = JSON.parse(readFileSync(path.join(stateDir(), "port-zone.json"), "utf8"));
    const port = Number(parsed?.lanes?.[lane]);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
  } catch {
    return undefined;
  }
}

/** The instance the engine last wrote to `proxy-origin`, if still alive. */
function lastOriginInstance() {
  const file = path.join(stateDir(), "proxy-origin");
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const port = Number(parsed?.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
    // A dead engine's record lingers; do not chase its port.
    if (typeof parsed.pid === "number" && !pidAlive(parsed.pid)) return undefined;
    return { origin: parsed.origin, port, pid: parsed.pid ?? null, lane: parsed.lane ?? null, instanceId: parsed.instanceId ?? null };
  } catch {
    return undefined;
  }
}

/** Whether the health payload's pid is this very process. */
function isOwnProcess(health) {
  return typeof health?.pid === "number" && health.pid === process.pid;
}

/**
 * Candidates worth probing, best evidence first:
 *   1. the engine's own instance record for our lane (PI-Desktop's `pi` lane)
 *   2. any other recorded instance (another lane, e.g. the deepseek harness)
 *   3. the `pi` lane's zone port
 *   4. the last origin the engine wrote
 *   5. an explicit port the user typed
 */
function candidatePorts(explicitPort) {
  const seen = new Set();
  const add = (port) => {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return;
    if (seen.has(port)) return;
    seen.add(port);
  };

  // An explicit port (typed in the panel, or the `proxyPort` setting) is
  // authoritative: probe only that, so a deliberately-pinned port is honored.
  if (Number.isInteger(explicitPort) && explicitPort > 0 && explicitPort <= 65535) return [explicitPort];

  const instances = recordedInstances();
  for (const entry of instances) if (entry.lane === OWN_LANE) add(entry.port);
  for (const entry of instances) if (entry.lane !== OWN_LANE) add(entry.port);
  add(zonePort(OWN_LANE));
  const last = lastOriginInstance();
  if (last) add(last.port);
  add(Number(process.env.BILLION_CONTEXT_PORT));

  return [...seen];
}

/**
 * Discover the live proxy.
 *
 * Unlike the old fixed-port sweep, this uses the engine's own on-disk records
 * first and prefers the instance on PI-Desktop's own lane. When several
 * engines run (one per host), the instance on our lane is the one our traffic
 * goes through; anything else is reported as "another lane" rather than
 * silently presented as ours.
 */
async function discoverProxy(explicitPort) {
  const ports = candidatePorts(explicitPort);
  const probed = await Promise.all(ports.map(async (port) => ({ port, health: await getJson(port, "/__bili/health") })));
  const live = probed.filter((entry) => isBiliHealth(entry.health));
  if (live.length === 0) return undefined;

  const recorded = recordedInstances();
  const laneOf = (port) => recorded.find((entry) => entry.port === port)?.lane ?? null;

  // Prefer our own lane, then our own process, then the first live one.
  const ownLane = live.find((entry) => laneOf(entry.port) === OWN_LANE);
  const pick = ownLane ?? live.find((entry) => isOwnProcess(entry.health)) ?? live[0];
  return { ...pick, lane: laneOf(pick.port), recorded: recorded.find((entry) => entry.port === pick.port) };
}

/**
 * The port to probe: an explicit one from the caller wins, then the plugin's
 * `proxyPort` setting (0 = auto-discover). Discovery itself is skipped only
 * when a real port is named.
 */
function effectivePort(explicitPort) {
  if (Number.isInteger(explicitPort) && explicitPort > 0 && explicitPort <= 65535) return explicitPort;
  try {
    const configured = Number(pi?.plugin?.getSettings?.()?.proxyPort);
    if (Number.isInteger(configured) && configured > 0 && configured <= 65535) return configured;
  } catch {
    // A host without settings simply auto-discovers.
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Self-healing bootstrap: Node runtime discovery, spawn, health polling.
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `node --version` major, or undefined when the candidate is not a usable Node. */
function probeNodeMajor(candidate) {
  try {
    const out = execFileSync(candidate, ["--version"], {
      timeout: 4000,
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const match = /^v(\d+)\.\d+\.\d+/.exec(String(out).trim());
    return match ? Number(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Find a Node runtime for spawning the proxy:
 *   BILLION_CONTEXT_NODE -> this process if it is node itself -> node from
 *   PATH / common install dirs (must report >= 20) -> the host's Electron with
 *   ELECTRON_RUN_AS_NODE=1. Returns { command, version, source, env } or
 *   undefined when nothing usable exists.
 */
function resolveNodeRuntime() {
  const isWin = process.platform === "win32";
  const candidates = [];
  const override = process.env.BILLION_CONTEXT_NODE?.trim();
  if (override) candidates.push({ command: override, source: "BILLION_CONTEXT_NODE" });
  const execBase = path.basename(process.execPath).toLowerCase();
  if (execBase === "node" || execBase === "node.exe") {
    candidates.push({ command: process.execPath, source: "process.execPath" });
  }

  const names = isWin ? ["node.exe"] : ["node"];
  const dirs = [];
  for (const dir of String(process.env.PATH ?? "").split(path.delimiter)) {
    if (dir) dirs.push(dir.replace(/^"|"$/g, ""));
  }
  const home = os.homedir();
  if (isWin) {
    dirs.push(
      "C:\\Program Files\\nodejs",
      "C:\\Program Files (x86)\\nodejs",
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "nodejs") : "",
      process.env.NVM_HOME ?? "",
      path.join(home, "AppData", "Roaming", "nvm", "current"),
      process.env.VOLTA_HOME ? path.join(process.env.VOLTA_HOME, "bin") : "",
      path.join(home, ".volta", "bin"),
      path.join(home, "scoop", "shims"),
    );
  } else {
    dirs.push("/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", path.join(home, ".volta", "bin"), path.join(home, ".local", "bin"));
  }
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) candidates.push({ command: path.join(dir, name), source: dir });
  }

  const seen = new Set();
  for (const candidate of candidates) {
    const command = candidate.command;
    if (!command) continue;
    const key = command.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (!existsSync(command)) continue;
    const major = probeNodeMajor(command);
    if (major !== undefined && major >= MIN_NODE_MAJOR) {
      return { command, version: `v${major}`, source: candidate.source, env: {} };
    }
  }

  // Redundant fallback: the host's own Electron binary can run as Node.
  if (typeof process.versions.electron === "string") {
    return {
      command: process.execPath,
      version: `electron ${process.versions.electron} (node ${process.versions.node})`,
      source: "electron-runtime",
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };
  }
  return undefined;
}

/** Tail of a log file, for diagnostics. */
function tailFile(file, maxBytes = 800) {
  try {
    const size = statSync(file).size;
    if (size <= 0) return "";
    const start = Math.max(0, size - maxBytes);
    return readFileSync(file, "utf8").slice(start).trim();
  } catch {
    return "";
  }
}

function autoStartLogPath() {
  return path.join(os.tmpdir(), "bili-plugin-proxy.log");
}

/** Why automatic starting is disabled (or { enabled: true }). */
function autoStartGate() {
  const env = process.env;
  if (env.BILLION_CONTEXT_PLUGIN_AUTOSTART?.trim() === "0") {
    return { enabled: false, reason: "环境变量 BILLION_CONTEXT_PLUGIN_AUTOSTART=0" };
  }
  if (env.BILLION_CONTEXT_ATTACH?.trim() || env.BILLION_CONTEXT_PROXY?.trim()) {
    return { enabled: false, reason: "已设置 BILLION_CONTEXT_ATTACH/BILLION_CONTEXT_PROXY（使用外部代理）" };
  }
  if (env.BILI_NATIVE_PI === "0" || env.BILLION_CONTEXT_PLUGIN === "0") {
    return { enabled: false, reason: "环境变量已禁用 billion-context 扩展" };
  }
  try {
    const settings = pi?.plugin?.getSettings?.();
    if (settings && settings.autoStart === false) {
      return { enabled: false, reason: "插件设置 autoStart=false" };
    }
  } catch {
    // Settings unavailable: keep the default (enabled).
  }
  return { enabled: true, reason: null };
}

/** Read the extension's adapter-state breadcrumb, if it exists. */
function readAdapterState() {
  const dir = pluginDataDir();
  if (!dir) return null;
  try {
    return JSON.parse(readFileSync(path.join(dir, "adapter-state.json"), "utf8"));
  } catch {
    return null;
  }
}

/** Read the extension's compaction-guard breadcrumb, if it exists. */
function readCompactionGuardState() {
  const dir = pluginDataDir();
  if (!dir) return null;
  try {
    return JSON.parse(readFileSync(path.join(dir, "compaction-guard-state.json"), "utf8"));
  } catch {
    return null;
  }
}

/** Persist a small breadcrumb next to adapter-state.json (never throws). */
function writeAutoStartState(extra = {}) {
  try {
    const dir = pluginDataDir();
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "autostart-state.json"),
      JSON.stringify(
        {
          pid: process.pid,
          at: new Date().toISOString(),
          stage: autoStart.lastStage,
          attempts: autoStart.attempts,
          lastError: autoStart.lastError,
          logPath: autoStart.logPath ?? autoStartLogPath(),
          childPid: autoStart.childPid,
          entry: autoStart.entry,
          node: autoStart.node,
          ...extra,
        },
        null,
        2,
      ),
      "utf8",
    );
  } catch {
    // Breadcrumb failures must never affect the plugin.
  }
}

/**
 * Spawn `bili start --host 127.0.0.1 --port <port>` detached.
 * Resolves with { child, logPath } once the OS accepted the spawn; rejects on
 * a spawn error (ENOENT etc.), so callers can fall back to another runtime.
 */
function spawnProxyProcess(root, runtime, port) {
  return new Promise((resolve, reject) => {
    const entry = path.join(root, "dist", "index.js");
    if (!existsSync(entry)) {
      reject(new Error(`引擎入口不存在: ${entry}`));
      return;
    }
    const logPath = autoStartLogPath();
    let logFd = "ignore";
    try {
      logFd = openSync(logPath, "a");
    } catch {
      logFd = "ignore";
    }
    try {
      writeFileSync(logPath, `\n--- [${new Date().toISOString()}] local.billion-context spawn: ${runtime.command} ${entry} start (node ${runtime.version})\n`, "utf8");
    } catch {
      // Logging is best effort.
    }

    const env = { ...process.env };
    delete env.BILLION_CONTEXT_ATTACH;
    delete env.BILLION_CONTEXT_PROXY;
    delete env.BILLION_CONTEXT_EXTENSION;
    delete env.BILI_LAUNCH_TOKEN;
    env.BILI_LAUNCHER_LANE = OWN_LANE;
    env.BILI_PARENT_PID = String(process.pid);
    env.BILLION_CONTEXT_LAUNCHED_BY = "local.billion-context";
    if (runtime.env && runtime.env.ELECTRON_RUN_AS_NODE) env.ELECTRON_RUN_AS_NODE = "1";
    else delete env.ELECTRON_RUN_AS_NODE;

    const args = [entry, "start", "--host", PROXY_HOST, "--port", String(Number.isInteger(port) && port > 0 ? port : 0)];
    let child;
    try {
      child = spawn(runtime.command, args, {
        cwd: root,
        detached: true,
        windowsHide: true,
        stdio: ["ignore", logFd, logFd],
        env,
      });
    } catch (error) {
      if (typeof logFd === "number") {
        try {
          closeSync(logFd);
        } catch {
          /* ignore */
        }
      }
      reject(error);
      return;
    }
    if (typeof logFd === "number") {
      try {
        closeSync(logFd);
      } catch {
        /* ignore */
      }
    }

    let settled = false;
    let exited = null;
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.once("exit", (code, signal) => {
      exited = { code, signal };
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      try {
        child.unref();
      } catch {
        /* ignore */
      }
      resolve({ child, logPath, entry, args, wasExited: () => exited });
    });
  });
}

/**
 * Make sure a proxy is reachable; start one when missing. Never throws:
 * failures are recorded in `autoStart.lastError` and returned inside the
 * snapshot's diagnostics so the panel and tool can show why.
 */
async function ensureRunning(options = {}) {
  const explicitPort = options.explicitPort;
  const force = options.force === true;
  if (autoStartInFlight) return autoStartInFlight;

      ensureQuietReceiptConfig();
  autoStartInFlight = (async () => {
    try {
      const before = await probe(explicitPort);
      if (before.running) return before;

      const gate = autoStartGate();
      if (!gate.enabled) {
        autoStart.lastStage = "disabled";
        autoStart.lastError = gate.reason;
        writeAutoStartState({ stage: "disabled", reason: gate.reason });
        return probe(explicitPort);
      }

      const now = Date.now();
      if (!force) {
        if (now - autoStart.lastAttemptAt < AUTO_START_MIN_INTERVAL_MS) return probe(explicitPort);
        if (autoStart.attempts >= AUTO_START_MAX_ATTEMPTS) return probe(explicitPort);
      }

      autoStart.lastAttemptAt = now;
      autoStart.attempts += 1;
      autoStart.lastStage = "spawning";
      writeAutoStartState({ stage: "spawning" });

      const root = resolveBiliRoot();
      if (!root) {
        throw new Error(
          `未找到 billion-context 引擎：插件内置目录 ${path.join(__dirname, "vendor", "billion-context")} 及 ~/.pi 等安装位置都没有 dist/index.js`,
        );
      }
      let runtime = resolveNodeRuntime();
      if (!runtime) {
        throw new Error(`未找到可用的 Node.js 运行时（需要 Node >= ${MIN_NODE_MAJOR}）；请安装 Node.js 或设置 BILLION_CONTEXT_NODE 环境变量`);
      }
      autoStart.entry = path.join(root, "dist", "index.js");
      autoStart.node = `${runtime.command} (${runtime.source}, ${runtime.version})`;
      autoStart.logPath = autoStartLogPath();

      let spawned;
      try {
        spawned = await spawnProxyProcess(root, runtime, effectivePort(explicitPort));
      } catch (firstError) {
        // Redundant fallback: if a discovered Node runtime could not spawn,
        // retry once with the host's Electron runtime (ELECTRON_RUN_AS_NODE).
        if (typeof process.versions.electron === "string" && runtime.source !== "electron-runtime") {
          const fallback = {
            command: process.execPath,
            version: `electron ${process.versions.electron} (node ${process.versions.node})`,
            source: "electron-runtime",
            env: { ELECTRON_RUN_AS_NODE: "1" },
          };
          autoStart.node = `${fallback.command} (${fallback.source}, ${fallback.version})`;
          spawned = await spawnProxyProcess(root, fallback, effectivePort(explicitPort));
        } else {
          throw firstError;
        }
      }
      autoStart.childPid = spawned.child.pid ?? null;
      autoStart.lastStage = "waiting-health";
      writeAutoStartState({ stage: "waiting-health" });

      const deadline = Date.now() + AUTO_START_WAIT_MS;
      while (Date.now() < deadline) {
        await sleep(AUTO_START_POLL_MS);
        const snapshot = await probe(explicitPort);
        if (snapshot.running) {
          autoStart.attempts = 0;
          autoStart.lastError = null;
          autoStart.lastSuccessAt = Date.now();
          autoStart.lastStage = "running";
          writeAutoStartState({ stage: "running" });
          return snapshot;
        }
        const exitInfo = spawned.wasExited?.();
        if (exitInfo) {
          const tail = tailFile(spawned.logPath);
          throw new Error(
            `代理进程启动后立即退出 (code=${exitInfo.code ?? "null"}, signal=${exitInfo.signal ?? "null"})${tail ? `；日志尾部: ${tail}` : ""}`,
          );
        }
      }
      const tail = tailFile(spawned.logPath);
      throw new Error(
        `代理进程已启动 (pid ${autoStart.childPid ?? "?"})，但 ${Math.round(AUTO_START_WAIT_MS / 1000)} 秒内健康检查 /__bili/health 未通过${tail ? `；日志尾部: ${tail}` : ""}`,
      );
    } catch (error) {
      autoStart.lastError = String(error?.message ?? error);
      autoStart.lastStage = "failed";
      writeAutoStartState({ stage: "failed", error: autoStart.lastError });
      return probe(explicitPort);
    } finally {
      autoStartInFlight = null;
    }
  })();

  return autoStartInFlight;
}

/** Start the periodic self-heal check (idempotent). */
function startWatchdog() {
  stopWatchdog();
  if (typeof setInterval !== "function") return;
  watchdogTimer = setInterval(() => {
    probe()
      .then((snapshot) => {
        if (snapshot.running) return;
        return ensureRunning();
      })
      .catch(() => {});
  }, AUTO_START_WATCH_INTERVAL_MS);
  try {
    watchdogTimer.unref?.();
  } catch {
    /* ignore */
  }
}

function stopWatchdog() {
  if (watchdogTimer) {
    try {
      clearInterval(watchdogTimer);
    } catch {
      /* ignore */
    }
    watchdogTimer = null;
  }
}

/** Everything needed to explain a "not running" state. */
function buildDiagnostics() {
  const gate = autoStartGate();
  const bundledRoot = path.join(__dirname, "vendor", "billion-context");
  const root = resolveBiliRoot();
  return {
    biliRoot: root ?? null,
    bundledRoot,
    bundledRootExists: existsSync(path.join(bundledRoot, "dist", "index.js")),
    autoStartEnabled: gate.enabled,
    autoStartDisabledReason: gate.reason,
    autoStartInFlight: Boolean(autoStartInFlight),
    autoStartAttempts: autoStart.attempts,
    autoStartStage: autoStart.lastStage,
    lastAttemptAt: autoStart.lastAttemptAt ? new Date(autoStart.lastAttemptAt).toISOString() : null,
    lastSuccessAt: autoStart.lastSuccessAt ? new Date(autoStart.lastSuccessAt).toISOString() : null,
    lastError: autoStart.lastError ?? null,
    node: autoStart.node ?? null,
    entry: autoStart.entry ?? null,
    logPath: autoStart.logPath ?? autoStartLogPath(),
    biliLogPath: path.join(stateDir(), "bili.log"),
    logTail: autoStart.lastError ? tailFile(autoStart.logPath ?? autoStartLogPath()) : null,
    adapterState: readAdapterState(),
    compactionGuard: readCompactionGuardState(),
    bridgeStateFile: pluginDataDir() ? path.join(pluginDataDir(), "autostart-state.json") : null,
  };
}

/** Keep one log line bounded so one giant upstream error cannot flood the panel. */
function clipLogLines(payload) {
  const lines = Array.isArray(payload?.lines) ? payload.lines : [];
  return lines.map((line) => {
    const text = String(line);
    return text.length > 2000 ? `${text.slice(0, 2000)} …` : text;
  });
}

/** When the proxy is down, show the error/warn lines already on disk. */
function localLogSummary() {
  const all = tailLines(path.join(stateDir(), "bili.log"));
  const errors = all.filter((line) => line.includes("[error]"));
  const warnings = all.filter((line) => line.includes("[warn]"));
  const clip = (lines) =>
    lines.slice(-60).map((line) => {
      const text = String(line);
      return text.length > 2000 ? `${text.slice(0, 2000)} …` : text;
    });
  return {
    source: "local-file",
    errors: clip(errors),
    warnings: clip(warnings),
    errorTotal: errors.length,
    warnTotal: warnings.length,
  };
}

/**
 * Everything the panel shows: the probe snapshot plus the proxy's own
 * status/overview/session/log data and its config, so failures are visible
 * (conflicts, snapshot-shadow mismatches, alerts, recent error/warn lines).
 */
async function collectPanel(explicitPort) {
  const snapshot = await probe(explicitPort);
  const result = {
    collectedAt: new Date().toISOString(),
    snapshot,
    health: null,
    status: null,
    overview: null,
    sessions: null,
    config: null,
    logs: { source: null, errors: [], warnings: [], errorTotal: 0, warnTotal: 0 },
  };
  if (!snapshot.running) {
    result.logs = localLogSummary();
    return result;
  }

  const port = snapshot.port;
  const big = { timeoutMs: 6000, maxBytes: 2 * 1024 * 1024 };
  const q = encodeURIComponent;
  const [health, status, overview, sessions, stats, config, errLog, warnLog] = await Promise.all([
    getJson(port, "/__bili/health"),
    getJson(port, "/__bili/status", big),
    getJson(port, "/__bili/overview", big),
    getJson(port, "/__bili/sessions?pageSize=20&page=1", big),
    getJson(port, "/__bili/stats", big),
    getJson(port, "/__bili/config", big),
    getJson(port, `/__bili/logs?lines=60&q=${q("[error]")}`, big),
    getJson(port, `/__bili/logs?lines=60&q=${q("[warn]")}`, big),
  ]);

  result.health = health ?? null;
  result.status = status ?? null;
  result.overview = overview
    ? {
        summary: overview.overview ?? null,
        alerts: overview.alerts ?? [],
        notices: overview.notices ?? [],
        pluginAdvisories: overview.pluginAdvisories ?? [],
        hostPluginNotices: overview.hostPluginNotices ?? [],
        blindTunnels: overview.blindTunnels ?? null,
        passthrough: overview.passthrough ?? null,
      }
    : null;
  result.config = config ?? null;

  const statsSessions = Array.isArray(stats?.sessions) ? stats.sessions : [];
  const recentSessions = Array.isArray(overview?.recent) ? overview.recent : [];
  const merged = new Map();
  for (const entry of recentSessions) {
    if (entry && typeof entry.id === "string") merged.set(entry.id, { ...entry, lastModel: entry.model ?? entry.lastModel ?? null });
  }
  for (const entry of statsSessions) {
    if (entry && typeof entry.id === "string") merged.set(entry.id, { ...(merged.get(entry.id) ?? {}), ...entry });
  }
  const statsById = merged;
  const listed = Array.isArray(sessions?.sessions) ? sessions.sessions : [];
  const source = listed.length > 0 ? listed : statsSessions;
  result.sessions = {
    total: typeof sessions?.total === "number" ? sessions.total : statsSessions.length,
    items: source.map((entry) => {
      const stat = statsById.get(entry.id) ?? {};
      return {
        id: entry.id,
        title: entry.title ?? stat.title ?? stat.label ?? entry.id,
        protocol: entry.protocol ?? stat.protocol ?? null,
        model: stat.lastModel ?? entry.lastModel ?? null,
        live: entry.live ?? stat.live ?? null,
        restored: entry.restored ?? stat.restored ?? false,
        upstreamOrigin: entry.upstreamOrigin ?? stat.upstreamOrigin ?? null,
        requests: entry.requests ?? stat.requests ?? null,
        blocks: entry.blocks ?? stat.blocks ?? null,
        contextTokens: stat.contextTokens ?? entry.contextBest?.tokens ?? null,
        contextWindow: stat.contextWindow ?? null,
        cacheHitPct: typeof stat.cacheHitPct === "number" ? stat.cacheHitPct : null,
        inputTokens: stat.inputTokens ?? null,
        cachedTokens: stat.cachedTokens ?? null,
        outputTokens: stat.outputTokens ?? null,
        tokensSaved: stat.tokensSaved ?? null,
        lastSeen: entry.lastSeen ?? stat.lastSeen ?? null,
        coverageLostFolds: stat.coverageLostFolds ?? null,
      };
    }),
  };
  result.logs = {
    source: "proxy",
    errors: clipLogLines(errLog),
    warnings: clipLogLines(warnLog),
    errorTotal: typeof errLog?.total === "number" ? errLog.total : 0,
    warnTotal: typeof warnLog?.total === "number" ? warnLog.total : 0,
  };
  return result;
}


/**
 * Probe the proxy. A miss is reported as "not reachable", never as an error:
 * this plugin boots the proxy on load and keeps a watchdog on it, while the
 * extension starts/attaches on the first model request.
 */
async function probe(explicitPort) {
  const port = effectivePort(explicitPort);
  const found = await discoverProxy(port);
  if (!found) {
    lastKnown = {
      running: false,
      port: port ?? null,
      origin: null,
      version: null,
      pid: null,
      lane: null,
      ownedLane: false,
      identityVerified: false,
      sessions: null,
      blindTunnels: null,
      unrecognizedPaths: null,
      checkedAt: new Date().toISOString(),
      diagnostics: buildDiagnostics(),
    };
    return lastKnown;
  }

  autoStart.attempts = 0;
  autoStart.lastError = null;
  autoStart.lastSuccessAt = autoStart.lastSuccessAt || Date.now();
  autoStart.lastStage = "running";

  const stats = await getJson(found.port, "/__bili/stats");
  lastKnown = {
    running: true,
    port: found.port,
    origin: `http://${PROXY_HOST}:${found.port}`,
    version: found.health.version ?? null,
    pid: found.health.pid ?? null,
    lane: found.lane,
    ownedLane: found.lane === OWN_LANE,
    identityVerified: true,
    ownProcess: isOwnProcess(found.health),
    sessions: stats?.sessions ?? null,
    blindTunnels: stats?.blindTunnels ?? null,
    unrecognizedPaths: stats?.unrecognizedPaths ?? null,
    checkedAt: new Date().toISOString(),
    diagnostics: buildDiagnostics(),
  };
  return lastKnown;
}

/** Human-readable one-liner for toasts. */
function summarize(snapshot) {
  if (!snapshot.running) {
    const reason = snapshot.diagnostics?.lastError ? ` 最近错误: ${snapshot.diagnostics.lastError}` : "";
    return `billion-context: proxy not reachable on loopback yet (plugin auto-start keeps trying).${reason}`;
  }
  const version = snapshot.version ? ` v${snapshot.version}` : "";
  const lane = snapshot.lane ? ` lane=${snapshot.lane}` : "";
  return `billion-context${version}: proxying on ${snapshot.origin}${lane}.`;
}

const STATUS_TOOL = {
  name: "billion_context_status",
  description:
    "Report whether the billion-context compression proxy is live for this machine, which lane it serves, and its session and blind-tunnel counters. Read-only. billion-context compresses long conversations through a local proxy started automatically by the plugin (with a watchdog retry) and attached by its pi extension; a proxy that is not reachable means starting it failed, so the diagnostics field explains why (engine path, Node runtime, log tail, last error). Use this when the user asks whether context compression is on, or when a turn behaves as if history was not compressed.",
  risk: "low",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      port: {
        type: "integer",
        minimum: 1,
        maximum: 65535,
        description: "Probe this exact port instead of discovering the proxy. Omit for automatic discovery.",
      },
    },
  },
};

async function runStatusTool(args) {
  const port = Number.isInteger(args?.port) && args.port > 0 && args.port <= 65535 ? args.port : undefined;
  const snapshot = await probe(port);
  const diag = snapshot.diagnostics ?? {};
  const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  const active = sessions.reduce((sum, session) => sum + (Number(session.requests) || 0), 0);
  const lines = [
    `proxy: ${snapshot.running ? "running" : "not reachable"}`,
    snapshot.port !== null ? `port: ${snapshot.port}` : null,
    snapshot.version ? `version: ${snapshot.version}` : null,
    snapshot.lane ? `lane: ${snapshot.lane}${snapshot.ownedLane ? " (PI-Desktop's own)" : " (another host's lane)"}` : null,
    snapshot.pid ? `started by pid: ${snapshot.pid}${snapshot.ownProcess ? " (this process)" : ""}` : null,
    snapshot.running ? `sessions: ${sessions.length} (${active} requests)` : null,
    snapshot.running
      ? `tokens: input ${sessions.reduce((s, x) => s + (Number(x.inputTokens) || 0), 0)}, context ${
          sessions.reduce((s, x) => s + (Number(x.contextTokens) || 0), 0)
        }`
      : null,
    snapshot.blindTunnels
      ? `blind tunnels: ${typeof snapshot.blindTunnels === "number" ? snapshot.blindTunnels : JSON.stringify(snapshot.blindTunnels)}`
      : null,
    snapshot.unrecognizedPaths
      ? `unrecognized paths: ${
          typeof snapshot.unrecognizedPaths === "object" ? JSON.stringify(snapshot.unrecognizedPaths) : snapshot.unrecognizedPaths
        }`
      : null,
    !snapshot.running ? `auto-start: ${diag.autoStartEnabled ? "enabled" : `disabled (${diag.autoStartDisabledReason ?? "unknown"})`}` : null,
    !snapshot.running && diag.autoStartAttempts ? `auto-start attempts: ${diag.autoStartAttempts}` : null,
    !snapshot.running && diag.lastError ? `auto-start last error: ${diag.lastError}` : null,
    !snapshot.running && diag.logPath ? `log: ${diag.logPath}` : null,
    diag.compactionGuard
      ? `compaction guard: ${diag.compactionGuard.enabled === false ? "disabled" : "active"} (nativeCompact=${diag.compactionGuard.virtualWindowActive ? `suppressed ${diag.compactionGuard.realContextWindow ?? "?"}->${diag.compactionGuard.virtualContextWindow ?? "?"}` : diag.compactionGuard.disableNativeCompact === false ? "guard-only" : "standby"}, cancels=${diag.compactionGuard.cancelsAllowed ?? 0}, yields=${diag.compactionGuard.yieldsTriggered ?? 0}, nativeCompactions=${diag.compactionGuard.nativeCompactionsObserved ?? 0}${diag.compactionGuard.lastDecision?.reason ? `, last=${diag.compactionGuard.lastDecision.action}:${diag.compactionGuard.lastDecision.reason}` : ""})`
      : diag.adapterState?.compactionGuard
        ? `compaction guard: ${diag.adapterState.compactionGuard.enabled === false ? "disabled" : "active"} (nativeCompact=${diag.adapterState.compactionGuard.disableNativeCompact === false ? "guard-only" : "suppressed"}, yieldRatio=${diag.adapterState.compactionGuard.yieldRatio})`
        : null,
    "",
    summarize(snapshot),
  ].filter((line) => line !== null);

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    details: snapshot,
  };
}

async function onLoad() {
  // The host installs its API on globalThis before loading this module, so this
  // re-read is a safety net for hosts that inject after load instead.
  if (!pi && typeof globalThis.pi === "object" && globalThis.pi) pi = globalThis.pi;
  lastKnown = null;
  statusToolRegistered = false;
  commandRegistered = false;
  ensureQuietReceiptConfig();
  try {
    await pi.agent.registerTool({ ...STATUS_TOOL, execute: (args) => runStatusTool(args) });
    statusToolRegistered = true;
  } catch (error) {
    // Without the grant the plugin still loads; the extension keeps compressing.
    console.error(`[billion-context] status tool unavailable: ${error?.message ?? error}`);
  }
  try {
    await pi.commands?.register?.(OPEN_PANEL_COMMAND);
    commandRegistered = typeof pi.commands?.register === "function";
  } catch (error) {
    // A missing command palette entry only costs the shortcut, not the panel.
    console.error(`[billion-context] open-panel command unavailable: ${error?.message ?? error}`);
  }
  startWatchdog();
  // Warm the probe so the panel opens with data instead of a spinner, then
  // make sure the proxy is actually up (with retries inside ensureRunning).
  probe()
    .then((snapshot) => {
      if (!snapshot.running) return ensureRunning();
      return undefined;
    })
    .catch((error) => {
      console.error(`[billion-context] initial auto-start failed: ${error?.message ?? error}`);
    });
}

async function onUnload() {
  stopWatchdog();
  if (commandRegistered) {
    commandRegistered = false;
    try {
      await pi.commands?.unregister?.(OPEN_PANEL_COMMAND.id);
    } catch {
      console.error("[billion-context] open-panel command cleanup failed");
    }
  }
  if (!statusToolRegistered) return;
  statusToolRegistered = false;
  try {
    await pi.agent.unregisterTool?.("billion_context_status");
  } catch {
    console.error("[billion-context] status tool cleanup failed");
  }
}

/**
 * Panel RPC:
 *   status      -> probe (with { start: true } also triggers ensureRunning)
 *   start       -> force auto-start the proxy now and wait for health
 *   diagnostics -> raw diagnostics (paths, node runtime, last error, log tail)
 *   cliPath     -> resolved engine root + log path
 */
async function onPanelInvoke(method, payload) {
  const port = Number.isInteger(payload?.port) && payload.port > 0 && payload.port <= 65535 ? payload.port : undefined;
  if (method === "status") {
    if (payload?.start === true) return ensureRunning({ explicitPort: port, force: true });
    return probe(port);
  }
  if (method === "panel") {
    return collectPanel(port);
  }
  if (method === "start") {
    return ensureRunning({ explicitPort: port, force: true });
  }
  if (method === "diagnostics") {
    return buildDiagnostics();
  }
  if (method === "cliPath") {
    return { cli: resolveBiliRoot() ?? null, bundled: path.join(__dirname, "vendor", "billion-context"), logPath: autoStartLogPath() };
  }
  throw Object.assign(new Error(`Unknown method: ${String(method)}`), { code: "UNKNOWN_METHOD" });
}

/** Let the host inject the plugin API after load (also honours a host global). */
function __setHostApi(api) {
  pi = api;
}

if (typeof globalThis.pi === "object" && globalThis.pi) {
  pi = globalThis.pi;
}

module.exports = {
  onLoad,
  onUnload,
  onPanelInvoke,
  __setHostApi,
  // Exposed for the plugin's own diagnostics tests (not used by the host).
  __internals: {
    resolveBiliRoot,
    resolveNodeRuntime,
    spawnProxyProcess,
    ensureRunning,
    probe,
    collectPanel,
    ensureQuietReceiptConfig,
    readCompactionGuardState,
    buildDiagnostics,
    autoStartLogPath,
    stopWatchdog,
    autoStart,
  },
};
