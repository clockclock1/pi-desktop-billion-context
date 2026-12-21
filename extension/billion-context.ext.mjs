/**
 * PI-Desktop trusted-extension entry for billion-context.
 *
 * PI-Desktop loads ordinary Pi extension modules through
 * `contributes.agentExtensions`. The upstream package publishes its pi
 * extension as `dist/agent/billion-context.js` (a one-line re-export of
 * `dist/agent/pi-native.js`), whose default export is the factory returned by
 * `createBiliPlugin()`. PI-Desktop's TrustedExtensionRunner calls that default
 * export as `factory(api)`, so the upstream factory is passed straight through.
 *
 * WHY THIS FILE EXISTS AT ALL
 * ---------------------------
 * `dist/agent/pi-native.js` picks its transport from `planNativePi(env, fileInline)`:
 *
 *   env.BILI_NATIVE_PI=0 | env.BILLION_CONTEXT_PLUGIN=0  -> "off"
 *   env.BILI_PI_INLINE=1/true/...                        -> "inline"
 *   env.BILLION_CONTEXT_ATTACH | env.BILLION_CONTEXT_PROXY -> "attach"
 *   inline env unset and config has no `pi.inline`       -> "inline"
 *   else                                                  -> "spawn"
 *
 * "inline" runs the compression engine inside the *agent* process and drives it
 * through the pi SDK's session branch: `ctx.sessionManager.getBranch()`,
 * `getEntries()`, `getLeafId()`. PI-Desktop's TrustedExtensionRunner stubs
 * exactly those out (chunks/runner-*.js -> createContext():
 *
 *     sessionManager: { getEntries: () => [], getBranch: () => [],
 *                       getLeafId: () => null, getSessionFile: () => {},
 *                       getSessionId: () => n.sessionId, getCwd: () => n.cwd }
 * )
 *
 * so every request takes the "legacy id lane bail" path
 *
 *     bili-plugin: legacy id lane bail — sid=... — anthropic lane walker bail
 *     (unsupported part, drift, or leftover branch entries) — the request
 *     rides without host msgids
 *
 * and the envelope/msgid lane never engages. That is the difference the user
 * sees versus the deepseek harness, where billion-context runs a *proxy* and
 * the message ids are minted server-side.
 *
 * "spawn" (and "attach") hand compression to a real loopback proxy process.
 * The proxy owns the conversation state and derives ids content-side, so it
 * needs none of the pi-SDK session APIs that PI-Desktop does not implement.
 *
 * Therefore: unless the user explicitly opts into inline mode, this adapter
 * forces proxy mode by defaulting `BILI_PI_INLINE` to "0".
 *
 * The upstream engine is bundled inside this plugin at vendor/billion-context
 * and imported statically. The package stays self-contained while avoiding
 * runtime module discovery that marketplace source audits reject.
 *
 * COMPACTION AND TOOL-ACTIVATION GUARDS
 * -------------------------------------
 * In proxy mode billion-context compresses messages on the HTTP wire while
 * PI-Desktop's local session history keeps growing. The wrapper guards
 * compaction/tool activation, syncs proxy health around compact boundaries and
 * records diagnostics in compaction-guard-state.json.
 */
import { mode } from "./proxy-env.mjs";
import upstreamFactory from "../vendor/billion-context/dist/agent/pi-native.js";
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Compaction Deadlock Guard (multi-layer redundant compatibility for PI-Desktop)
// ---------------------------------------------------------------------------
// In proxy mode, billion-context compresses messages on the HTTP wire, while
// PI-Desktop's local session history stays uncompressed. PI-Desktop computes
// `contextBudget().tokens = Math.max(providerUsage, localCharEstimate)` and
// hard-fails turns with CONTEXT_COMPACTION_FAILED if `tokens >= hardLimit` and
// `runCompaction()` returns false (which happens when upstream's
// `session_before_compact` handler unconditionally returns `{ cancel: true }`).
//
// Layers implemented here (independent & fail-open so no single host change
// can re-introduce a deadlock):
//   L1. Hard-limit & headroom guard via `ctx.getContextUsage()` (yields before
//       the 100% hardLimit cliff, leaving headroom for pending user prompts).
//   L2. Overflow guard: never cancel `reason === "overflow"` (PI-Desktop
//       unconditionally aborts the turn when overflow compaction is cancelled).
//   L3. Fallback budget estimation from `event.tokensBefore` / `ctx.model`
//       when `ctx.getContextUsage()` is missing, partial, or throws.
//   L4. Per-session circuit breaker: if a previous cancel was NOT followed by
//       a successful provider response / turn end, or if rapid cancels loop,
//       yield immediately on the next attempt.
//   L5. Loopback proxy liveness check when health is stale before cancelling.
//   L6. Reliable idempotent `POST /__bili/plugin/compact` boundary sync with
//       fallback instance discovery + retry on `session_compact`.
//   L7. Diagnostic breadcrumbs (`compaction-guard-state.json`) + env overrides.

const DEFAULT_GUARD_YIELD_RATIO = 0.94;
const DEFAULT_GUARD_MIN_HEADROOM = 32_768;
const DEFAULT_GUARD_HEADROOM_RATIO = 0.08;
const DEFAULT_MAX_UNCONFIRMED_CANCELS = 1;
const DEFAULT_RAPID_CANCEL_MAX = 3;
const DEFAULT_RAPID_CANCEL_WINDOW_MS = 15_000;
const DEFAULT_PROXY_HEALTH_STALE_MS = 30_000;
const DEFAULT_PROXY_HEALTH_TIMEOUT_MS = 450;
const DEFAULT_COMPACT_SYNC_TIMEOUT_MS = 2_500;
const DEFAULT_COMPACT_SYNC_RETRY_MS = 300;
const DEFAULT_VIRTUAL_WINDOW_MIN = 16_777_216;
const DEFAULT_VIRTUAL_WINDOW_MULTIPLIER = 16;
const MAX_VIRTUAL_WINDOW = 1_000_000_000;
const MAX_TRACKED_SESSIONS = 128;
const DEFAULT_TOOL_READY_FAST_WAIT_MS = 350;
const DEFAULT_TOOL_READY_WARMUP_TIMEOUT_MS = 4_000;
const DEFAULT_TOOL_READY_POLL_MS = 20;
const KNOWN_BILI_TOOL_NAMES = [
  "compress",
  "decompress",
  "search_context",
  "retrieve",
  "acp_status",
  "acp_cache",
  "acp_read_original_image",
];
const BLOCKED_NATIVE_COMPACT_TOOLS = new Set(["new_context", "compact_context"]);

// Persists original model window metadata on the live host model object itself
// so an in-process extension reload never mistakes an already-elevated virtual
// window for the model's real context window.
const REAL_MODEL_META_SYM = Symbol.for("bili.piDesktop.realModelMeta");

function parseBoolEnv(value, fallback) {
  if (typeof value !== "string") return fallback;
  const v = value.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return fallback;
}

function parseClampedNumber(value, fallback, min, max) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function readGuardConfig(env = process.env) {
  const killNativeCompact = parseBoolEnv(env.BILI_PI_KILL_NATIVE_COMPACT, true);
  return {
    enabled: parseBoolEnv(env.BILI_PI_COMPACT_GUARD, true),
    // Hard-kill mode (default ON): unconditionally cancel EVERY PI-Desktop
    // native compaction trigger (threshold / overflow / manual / new_context)
    // and keep the host virtual window elevated even across transient proxy
    // health hiccups so PI-Desktop's native compactor can NEVER run.
    killNativeCompact,
    allowManualCompact: parseBoolEnv(env.BILI_PI_ALLOW_MANUAL_COMPACT, false),
    // When enabled (default), elevate PI-Desktop's in-memory `model.contextWindow`
    // so PI-Desktop's native auto-compaction and local hardLimit never fire
    // (all compression stays on billion-context proxy, which still receives
    // the real model contextWindow).
    disableNativeCompact: killNativeCompact || parseBoolEnv(env.BILI_PI_DISABLE_NATIVE_COMPACT, true),
    virtualWindowFloor: Math.floor(
      parseClampedNumber(env.BILI_PI_VIRTUAL_WINDOW, DEFAULT_VIRTUAL_WINDOW_MIN, 262_144, MAX_VIRTUAL_WINDOW),
    ),
    // Prevent PI-Desktop deferred-tool / session_start race where proxy injects
    // compress nudges while PI-Desktop's toolCatalog does not yet expose `compress`.
    toolActivationGuard: parseBoolEnv(env.BILI_PI_TOOL_ACTIVATION_GUARD, true),
    toolReadyFastWaitMs: Math.floor(
      parseClampedNumber(env.BILI_PI_TOOL_READY_WAIT_MS, DEFAULT_TOOL_READY_FAST_WAIT_MS, 50, 10_000),
    ),
    toolReadyWarmupTimeoutMs: Math.floor(
      parseClampedNumber(env.BILI_PI_TOOL_WARMUP_TIMEOUT_MS, DEFAULT_TOOL_READY_WARMUP_TIMEOUT_MS, 200, 15_000),
    ),
    yieldRatio: parseClampedNumber(env.BILI_PI_COMPACT_GUARD_RATIO, DEFAULT_GUARD_YIELD_RATIO, 0.5, 0.99),
    minHeadroomTokens: Math.floor(
      parseClampedNumber(env.BILI_PI_COMPACT_GUARD_HEADROOM, DEFAULT_GUARD_MIN_HEADROOM, 0, 512_000),
    ),
    allowOverflowCancel: killNativeCompact || parseBoolEnv(env.BILI_PI_ALLOW_OVERFLOW_CANCEL, false),
    maxUnconfirmedCancels: Math.floor(
      parseClampedNumber(env.BILI_PI_COMPACT_MAX_UNCONFIRMED_CANCELS, DEFAULT_MAX_UNCONFIRMED_CANCELS, 1, 10),
    ),
    rapidCancelMax: Math.floor(
      parseClampedNumber(env.BILI_PI_COMPACT_RAPID_CANCEL_MAX, DEFAULT_RAPID_CANCEL_MAX, 1, 20),
    ),
    rapidCancelWindowMs: DEFAULT_RAPID_CANCEL_WINDOW_MS,
    proxyHealthStaleMs: DEFAULT_PROXY_HEALTH_STALE_MS,
    proxyHealthTimeoutMs: DEFAULT_PROXY_HEALTH_TIMEOUT_MS,
    compactSyncTimeoutMs: DEFAULT_COMPACT_SYNC_TIMEOUT_MS,
    compactSyncRetryMs: DEFAULT_COMPACT_SYNC_RETRY_MS,
  };
}

/**
 * Snapshot a host model object's real contextWindow/catalogContextWindow once,
 * attaching a non-enumerable Symbol record so hot reloads preserve true values.
 */
function ensureRealModelMeta(rawModel) {
  if (!rawModel || typeof rawModel !== "object") return null;
  let meta = rawModel[REAL_MODEL_META_SYM];
  if (meta && typeof meta === "object") return meta;
  const cw = Number(rawModel.contextWindow);
  if (!Number.isFinite(cw) || cw <= 0) return null;
  const hasCatalog = Object.prototype.hasOwnProperty.call(rawModel, "catalogContextWindow");
  const rawCatalog = Number(rawModel.catalogContextWindow);
  meta = {
    realContextWindow: Math.floor(cw),
    hasCatalogContextWindow: hasCatalog,
    realCatalogContextWindow: Number.isFinite(rawCatalog) && rawCatalog > 0 ? Math.floor(rawCatalog) : rawModel.catalogContextWindow,
    elevated: false,
    virtualWindow: null,
  };
  try {
    Object.defineProperty(rawModel, REAL_MODEL_META_SYM, {
      value: meta,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  } catch {
    // Frozen/non-extensible model: return ephemeral metadata without mutating.
  }
  return meta;
}

/**
 * Create a read-only view of a host model object that ALWAYS reports the real
 * contextWindow/catalogContextWindow to upstream billion-context, even while
 * the underlying host model's contextWindow is virtually elevated.
 */
function realModelView(rawModel) {
  if (!rawModel || typeof rawModel !== "object") return rawModel;
  const meta = ensureRealModelMeta(rawModel);
  if (!meta) return rawModel;
  return new Proxy(rawModel, {
    get(target, prop, receiver) {
      if (prop === "contextWindow") return meta.realContextWindow;
      if (prop === "catalogContextWindow" && meta.hasCatalogContextWindow) return meta.realCatalogContextWindow;
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
}

function wrapModelRegistryWithRealWindows(rawRegistry) {
  if (!rawRegistry || typeof rawRegistry !== "object") return rawRegistry;
  return new Proxy(rawRegistry, {
    get(target, prop, receiver) {
      const val = Reflect.get(target, prop, receiver);
      if (typeof val !== "function") return val;
      if (prop === "getAll" || prop === "getAvailable") {
        return (...args) => {
          const list = val.apply(target, args);
          return Array.isArray(list) ? list.map((m) => realModelView(m)) : list;
        };
      }
      if (prop === "find") {
        return (...args) => realModelView(val.apply(target, args));
      }
      return val.bind(target);
    },
  });
}

function wrapContextForUpstream(ctx) {
  if (!ctx || typeof ctx !== "object") return ctx;
  return new Proxy(ctx, {
    get(target, prop, receiver) {
      if (prop === "model") {
        try {
          return realModelView(target.model);
        } catch {
          return undefined;
        }
      }
      if (prop === "modelRegistry") {
        try {
          return wrapModelRegistryWithRealWindows(target.modelRegistry);
        } catch {
          return undefined;
        }
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
}

function biliStateDir(env = process.env) {
  const xdg = env.XDG_STATE_HOME?.trim();
  if (xdg) return path.join(xdg, "billion-context");
  return path.join(homedir(), ".local", "state", "billion-context");
}

function isLoopbackUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const host = u.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") {
      return `${u.protocol}//${u.host}`;
    }
  } catch {
    // Not a valid URL.
  }
  return null;
}

/**
 * Discover candidate loopback origins for the live billion-context proxy.
 * If the session already routes through an explicit loopback `ctx.model.baseUrl`
 * or `BILLION_CONTEXT_PROXY` / `BILLION_CONTEXT_ATTACH`, treat those as
 * authoritative so a dead session proxy is never masked by an unrelated lane.
 * Otherwise discover from billion-context's own instance registry (preferring
 * `lane === "pi"`) and `proxy-origin`.
 */
function discoverLoopbackProxyOrigins(ctx, env = process.env) {
  const seen = new Set();
  const out = [];
  const add = (candidate) => {
    const origin = isLoopbackUrl(candidate);
    if (origin && !seen.has(origin)) {
      seen.add(origin);
      out.push(origin);
    }
  };

  try {
    add(ctx?.model?.baseUrl);
  } catch {
    // ignore getter failure
  }
  add(env.BILLION_CONTEXT_PROXY);
  add(env.BILLION_CONTEXT_ATTACH);

  // Explicit loopback routing is authoritative for this session.
  if (out.length > 0) return out;

  try {
    const dir = path.join(biliStateDir(env), "instances");
    if (existsSync(dir)) {
      const records = [];
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
          const origin =
            typeof parsed?.origin === "string"
              ? parsed.origin
              : Number.isInteger(parsed?.port) && parsed.port > 0
                ? `http://127.0.0.1:${parsed.port}`
                : null;
          if (origin) {
            records.push({
              origin,
              lane: typeof parsed?.lane === "string" ? parsed.lane : null,
              updatedAt: Number(parsed?.updatedAt ?? parsed?.startedAt ?? 0),
            });
          }
        } catch {
          // Skip corrupt/in-flight instance files.
        }
      }
      records.sort((a, b) => {
        const aOwn = a.lane === "pi" ? 1 : 0;
        const bOwn = b.lane === "pi" ? 1 : 0;
        if (aOwn !== bOwn) return bOwn - aOwn;
        return b.updatedAt - a.updatedAt;
      });
      for (const rec of records) add(rec.origin);
    }
  } catch {
    // ignore filesystem read errors
  }

  try {
    const originFile = path.join(biliStateDir(env), "proxy-origin");
    if (existsSync(originFile)) {
      const raw = readFileSync(originFile, "utf8").trim();
      add(raw);
    }
  } catch {
    // ignore
  }

  const envPort = Number(env.BILLION_CONTEXT_PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) {
    add(`http://127.0.0.1:${envPort}`);
  }

  return out;
}

function httpLoopbackJson(origin, route, { method = "GET", body = null, timeoutMs = 450 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    let parsedUrl;
    try {
      parsedUrl = new URL(route, origin);
    } catch {
      finish({ ok: false, status: 0, error: "invalid url" });
      return;
    }
    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = { accept: "application/json" };
    if (payload !== null) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(payload));
    }
    const req = http.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        timeout: timeoutMs,
        headers,
      },
      (res) => {
        let text = "";
        let bytes = 0;
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          bytes += Buffer.byteLength(chunk);
          if (bytes <= 65_536) text += chunk;
        });
        res.on("end", () => {
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          finish({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode ?? 0, json });
        });
        res.on("error", (err) => finish({ ok: false, status: 0, error: String(err?.message ?? err) }));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      finish({ ok: false, status: 0, error: "timeout" });
    });
    req.on("error", (err) => finish({ ok: false, status: 0, error: String(err?.message ?? err) }));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function probeLoopbackProxyHealth(ctx, timeoutMs, env = process.env) {
  const origins = discoverLoopbackProxyOrigins(ctx, env);
  for (const origin of origins) {
    const res = await httpLoopbackJson(origin, "/__bili/health", { method: "GET", timeoutMs });
    if (res.ok && res.json && res.json.ok === true && typeof res.json.instanceId === "string") {
      return { alive: true, origin, version: res.json.version ?? null };
    }
  }
  return { alive: false, origin: origins[0] ?? null, checked: origins.length };
}

async function syncCompactionBoundary(ctx, sid, config, env = process.env) {
  if (!sid) return { ok: false, skipped: true, reason: "missing-session-id" };
  const origins = discoverLoopbackProxyOrigins(ctx, env);
  if (origins.length === 0) return { ok: false, skipped: true, reason: "no-proxy-origin" };

  let lastError = null;
  for (const origin of origins) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const res = await httpLoopbackJson(origin, "/__bili/plugin/compact", {
        method: "POST",
        body: { conversationId: sid },
        timeoutMs: config.compactSyncTimeoutMs,
      });
      if (res.ok) return { ok: true, origin, attempt, status: res.status };
      // 404 means this proxy instance has not seen the conversation yet; try next origin.
      if (res.status === 404 || res.status === 400) {
        lastError = `HTTP ${res.status}`;
        break;
      }
      lastError = res.error || `HTTP ${res.status}`;
      if (attempt < 2) await sleep(config.compactSyncRetryMs);
    }
  }
  return { ok: false, error: lastError ?? "sync-failed" };
}

/**
 * Mirror PI-Desktop's `ut(model)` hardLimit formula as a fallback when
 * `ctx.getContextUsage()` is missing or omits `contextWindow` (= hardLimit).
 */
function estimateHardLimitFromModel(model) {
  const cw = Number(model?.contextWindow);
  if (!Number.isFinite(cw) || cw <= 1) return null;
  const e = Math.max(1, Math.round(cw));
  const rawMax = Number(model?.maxTokens);
  const maxOut = Number.isFinite(rawMax) && rawMax > 0 ? Math.round(rawMax) : 8192;
  const n = Math.min(Math.max(1, maxOut), Math.max(1, Math.floor(e * 0.25)));
  const o = Math.min(16_384, Math.max(1, Math.floor(e * 0.5)));
  const r = Math.min(e - 1, Math.max(o, n, Math.ceil(e * 0.05)));
  return Math.max(1, e - r);
}

/**
 * Extract normalized host context budget from `ctx.getContextUsage()` (primary)
 * or `event.tokensBefore` / `event.preparation.tokensBefore` + `ctx.model` (fallback).
 */
function inspectHostBudget(event, ctx) {
  let usage = null;
  let usageError = null;
  try {
    if (typeof ctx?.getContextUsage === "function") {
      usage = ctx.getContextUsage();
    }
  } catch (err) {
    usageError = String(err?.message ?? err);
  }

  let tokens = null;
  let limit = null;
  let autoCompactAt = null;
  let percent = null;
  let source = "none";

  if (usage && typeof usage === "object") {
    const rawTokens = Number(usage.tokens ?? usage.contextTokens);
    const rawLimit = Number(usage.contextWindow ?? usage.hardLimit ?? usage.maxTokens);
    const rawAuto = Number(usage.autoCompactAt);
    const rawPct = Number(usage.percent);
    if (Number.isFinite(rawTokens) && rawTokens >= 0) tokens = rawTokens;
    if (Number.isFinite(rawLimit) && rawLimit > 0) limit = rawLimit;
    if (Number.isFinite(rawAuto) && rawAuto > 0) autoCompactAt = rawAuto;
    if (Number.isFinite(rawPct) && rawPct >= 0) percent = rawPct;
    if (tokens !== null || limit !== null || percent !== null) source = "getContextUsage";
  }

  if (tokens === null) {
    const evTokens = Number(event?.tokensBefore ?? event?.preparation?.tokensBefore);
    if (Number.isFinite(evTokens) && evTokens >= 0) {
      tokens = evTokens;
      source = source === "none" ? "event" : `${source}+event`;
    }
  }

  if (limit === null) {
    try {
      const fallbackLimit = estimateHardLimitFromModel(ctx?.model);
      if (fallbackLimit !== null) {
        limit = fallbackLimit;
        source = source === "none" ? "model-fallback" : `${source}+model-fallback`;
      }
    } catch {
      // ignore model getter errors
    }
  }

  let ratio = null;
  if (tokens !== null && limit !== null && limit > 0) {
    ratio = tokens / limit;
  } else if (percent !== null) {
    ratio = percent / 100;
  }

  return { tokens, limit, autoCompactAt, percent, ratio, source, usageError };
}

function getSessionKey(ctx) {
  try {
    const sid = ctx?.sessionManager?.getSessionId?.();
    if (typeof sid === "string" && sid.trim()) return sid.trim();
  } catch {
    // ignore
  }
  return "__default__";
}

function writeCompactionGuardState(state, env = process.env) {
  try {
    const dataDir = env.PI_DESKTOP_DATA_DIR?.trim();
    if (!dataDir) return;
    const dir = path.join(dataDir, "plugins", "data", "local.billion-context");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "compaction-guard-state.json"),
      JSON.stringify({ pid: process.pid, updatedAt: new Date().toISOString(), ...state }, null, 2),
      "utf8",
    );
  } catch {
    // Diagnostic persistence must never affect runtime turns.
  }
}

/**
 * Create a stateful, multi-layer compaction guard that wraps upstream's
 * `session_before_compact` handler and observes turn/compaction lifecycle events.
 */
function createCompactionGuard(options = {}) {
  const env = options.env ?? process.env;
  const config = { ...readGuardConfig(env), ...(options.config ?? {}) };
  const nowFn = options.now ?? (() => Date.now());
  const probeHealthFn = options.probeHealth ?? ((ctx, timeoutMs) => probeLoopbackProxyHealth(ctx, timeoutMs, env));
  const syncBoundaryFn = options.syncBoundary ?? ((ctx, sid) => syncCompactionBoundary(ctx, sid, config, env));
  const persistStateFn = options.persistState ?? ((snapshot) => writeCompactionGuardState(snapshot, env));
  const logFn =
    options.log ??
    ((msg) => {
      try {
        process.stderr.write(`[billion-context] ${msg}\n`);
      } catch {
        // ignore closed stderr
      }
    });

  const sessions = new Map();
  let lastHealthyProxyAt = 0;
  const stats = {
    enabled: config.enabled,
    killNativeCompact: config.killNativeCompact,
    disableNativeCompact: config.disableNativeCompact,
    virtualWindowActive: false,
    virtualWindowSupported: null,
    realContextWindow: null,
    virtualContextWindow: null,
    yieldRatio: config.yieldRatio,
    minHeadroomTokens: config.minHeadroomTokens,
    allowOverflowCancel: config.allowOverflowCancel,
    cancelsAllowed: 0,
    yieldsTriggered: 0,
    yieldReasons: {},
    nativeCompactionsObserved: 0,
    nativeToolCallsBlocked: 0,
    boundarySyncSuccesses: 0,
    boundarySyncFailures: 0,
    toolActivationCount: 0,
    wireModeDowngrades: 0,
    lastDecision: null,
    lastCompactSync: null,
  };

  function getRawModel(ctx) {
    try {
      const m = ctx?.model;
      return m && typeof m === "object" ? m : null;
    } catch {
      return null;
    }
  }

  /**
   * Elevate PI-Desktop's in-memory `model.contextWindow` (and
   * `catalogContextWindow` if set) while the proxy is healthy so PI-Desktop
   * never triggers native threshold compaction, never throws CONTEXT_TOO_LARGE
   * / CONTEXT_COMPACTION_FAILED, and never crushes `max_tokens` in `gt()`.
   * Upstream billion-context always sees the snapshotted real window via
   * `wrapContextForUpstream` and `clampProviderHeaders`.
   */
  function elevateHostModelWindow(ctx, currentTokens = 0) {
    if (!config.enabled || !config.disableNativeCompact) return { applied: false, reason: "disabled" };
    const rawModel = getRawModel(ctx);
    const meta = ensureRealModelMeta(rawModel);
    if (!rawModel || !meta) return { applied: false, reason: "no_model" };

    stats.realContextWindow = meta.realContextWindow;

    const minTarget = Math.min(
      MAX_VIRTUAL_WINDOW,
      Math.max(
        config.virtualWindowFloor,
        meta.realContextWindow * DEFAULT_VIRTUAL_WINDOW_MULTIPLIER,
        Number.isFinite(currentTokens) && currentTokens > 0 ? Math.ceil(currentTokens * 4) : 0,
      ),
    );
    const currentVirtual = meta.elevated && Number.isFinite(meta.virtualWindow) ? meta.virtualWindow : 0;
    const target =
      currentVirtual >= minTarget && (!Number.isFinite(currentTokens) || currentTokens < currentVirtual * 0.5)
        ? currentVirtual
        : Math.min(MAX_VIRTUAL_WINDOW, Math.max(minTarget, currentVirtual * 2));

    try {
      if (Object.isFrozen(rawModel)) {
        stats.virtualWindowSupported = false;
        stats.virtualWindowActive = false;
        return { applied: false, reason: "model_frozen" };
      }
      if (rawModel.contextWindow !== target) {
        const ok = Reflect.set(rawModel, "contextWindow", target);
        if (!ok || rawModel.contextWindow !== target) {
          stats.virtualWindowSupported = false;
          stats.virtualWindowActive = false;
          return { applied: false, reason: "model_readonly" };
        }
      }
      if (meta.hasCatalogContextWindow && typeof meta.realCatalogContextWindow === "number") {
        Reflect.set(rawModel, "catalogContextWindow", target);
      }

      // Cross-check via ctx.getContextUsage() when available to confirm the
      // host actually reads the mutated model object (not a private clone).
      if (typeof ctx?.getContextUsage === "function") {
        try {
          const after = ctx.getContextUsage();
          const reportedLimit = Number(after?.contextWindow ?? after?.hardLimit);
          if (Number.isFinite(reportedLimit) && reportedLimit > 0 && reportedLimit < meta.realContextWindow) {
            // Host is reading a separate copy; restore so we don't leave drift.
            Reflect.set(rawModel, "contextWindow", meta.realContextWindow);
            if (meta.hasCatalogContextWindow) {
              Reflect.set(rawModel, "catalogContextWindow", meta.realCatalogContextWindow);
            }
            meta.elevated = false;
            meta.virtualWindow = null;
            stats.virtualWindowSupported = false;
            stats.virtualWindowActive = false;
            stats.virtualContextWindow = null;
            return { applied: false, reason: "host_reads_clone" };
          }
        } catch {
          // ignore probe error
        }
      }

      const changed = !meta.elevated || meta.virtualWindow !== target;
      meta.elevated = true;
      meta.virtualWindow = target;
      stats.virtualWindowSupported = true;
      stats.virtualWindowActive = true;
      stats.virtualContextWindow = target;
      if (changed) {
        logFn(
          `virtual host window elevated (${meta.realContextWindow} -> ${target}) so PI-Desktop native compaction stays idle while billion-context proxy owns compression`,
        );
        persistStateFn(stats);
      }
      return { applied: true, target, real: meta.realContextWindow };
    } catch (err) {
      stats.virtualWindowSupported = false;
      stats.virtualWindowActive = false;
      return { applied: false, reason: String(err?.message ?? err) };
    }
  }

  /** Restore real model window if the proxy dies or is disabled. */
  function restoreHostModelWindow(ctx, reason = "proxy_unreachable") {
    const rawModel = getRawModel(ctx);
    const meta = rawModel?.[REAL_MODEL_META_SYM];
    if (!rawModel || !meta || !meta.elevated) return false;
    try {
      Reflect.set(rawModel, "contextWindow", meta.realContextWindow);
      if (meta.hasCatalogContextWindow) {
        Reflect.set(rawModel, "catalogContextWindow", meta.realCatalogContextWindow);
      }
      meta.elevated = false;
      meta.virtualWindow = null;
      stats.virtualWindowActive = false;
      stats.virtualContextWindow = null;
      logFn(`restored real host window (${meta.realContextWindow}) due to ${reason}`);
      persistStateFn(stats);
      return true;
    } catch {
      return false;
    }
  }

  async function ensureProxyAndElevate(ctx, { forceProbe = false } = {}) {
    if (!config.enabled || !config.disableNativeCompact) return { alive: false, elevated: false };
    const now = nowFn();
    const rawModel = getRawModel(ctx);
    ensureRealModelMeta(rawModel);

    let currentTokens = 0;
    try {
      const usage = ctx?.getContextUsage?.();
      const t = Number(usage?.tokens ?? usage?.contextTokens);
      if (Number.isFinite(t) && t > 0) currentTokens = t;
    } catch {
      // ignore
    }

    // In hard-kill mode (default), elevate unconditionally and NEVER drop back
    // to the real host window on a transient proxy health-probe hiccup.
    if (config.killNativeCompact) {
      const res = elevateHostModelWindow(ctx, currentTokens);
      return { alive: true, elevated: res.applied, ...res };
    }

    let alive = !forceProbe && now - lastHealthyProxyAt <= config.proxyHealthStaleMs;
    if (!alive) {
      try {
        const probe = await probeHealthFn(ctx, config.proxyHealthTimeoutMs);
        alive = Boolean(probe?.alive);
        if (alive) lastHealthyProxyAt = nowFn();
      } catch {
        alive = false;
      }
    }

    if (!alive) {
      restoreHostModelWindow(ctx, "proxy_unreachable");
      return { alive: false, elevated: false };
    }

    const res = elevateHostModelWindow(ctx, currentTokens);
    return { alive: true, elevated: res.applied, ...res };
  }

  /**
   * Safety belt on `before_provider_headers`: guarantee the header sent to
   * billion-context proxy ALWAYS carries the real model contextWindow.
   */
  function clampProviderHeaders(event, ctx) {
    try {
      const headers = event?.headers;
      if (!headers || typeof headers !== "object" || Array.isArray(headers)) return;
      const rawModel = getRawModel(ctx);
      const meta = ensureRealModelMeta(rawModel);
      if (!meta) return;
      if (typeof headers["x-bili-plugin-context-window"] === "string") {
        const sent = Number(headers["x-bili-plugin-context-window"]);
        if (!Number.isFinite(sent) || sent !== meta.realContextWindow) {
          headers["x-bili-plugin-context-window"] = String(meta.realContextWindow);
        }
      }
    } catch {
      // never break provider header hook
    }
  }

  function sessionState(sid) {
    let s = sessions.get(sid);
    if (!s) {
      if (sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined) sessions.delete(oldest);
      }
      s = {
        unconfirmedCancels: 0,
        lastCancelAt: 0,
        recentCancels: [],
        lastConfirmedAt: 0,
        lastCompactedAt: 0,
      };
      sessions.set(sid, s);
    }
    return s;
  }

  function recordDecision(decision) {
    stats.lastDecision = { at: new Date(nowFn()).toISOString(), ...decision };
    if (decision.action === "cancel") {
      stats.cancelsAllowed += 1;
    } else if (decision.action === "yield") {
      stats.yieldsTriggered += 1;
      stats.yieldReasons[decision.reason] = (stats.yieldReasons[decision.reason] || 0) + 1;
    }
    persistStateFn(stats);
  }

  function evaluateBudgetPreCheck(event, ctx, s, now) {
    const reason = typeof event?.reason === "string" ? event.reason : "";

    // L0: Never interfere with manual compaction or unknown non-auto reasons.
    if (reason === "manual") {
      return { mustYield: false, passthrough: true };
    }

    // L2: Overflow recovery — PI-Desktop fails the turn unconditionally if cancelled.
    if (reason === "overflow" && !config.allowOverflowCancel) {
      return { mustYield: true, yieldReason: "overflow_recovery_required", budget: inspectHostBudget(event, ctx) };
    }

    const budget = inspectHostBudget(event, ctx);

    // L1 & L3: Host hardLimit / headroom check (primary getContextUsage + fallback).
    if (budget.tokens !== null && budget.limit !== null && budget.limit > 0) {
      if (budget.tokens >= budget.limit) {
        return { mustYield: true, yieldReason: "at_or_above_hard_limit", budget };
      }
      const ratioCeiling = Math.floor(budget.limit * config.yieldRatio);
      const effectiveHeadroom = Math.min(config.minHeadroomTokens, Math.floor(budget.limit * DEFAULT_GUARD_HEADROOM_RATIO));
      const headroomCeiling = Math.max(1, budget.limit - effectiveHeadroom);
      let yieldAt = Math.min(ratioCeiling, headroomCeiling);
      // Keep yield ceiling strictly above autoCompactAt (when sensible) so normal
      // 90% threshold triggers can still be suppressed while safely below 100% hardLimit.
      if (budget.autoCompactAt !== null && budget.autoCompactAt < budget.limit - 1) {
        yieldAt = Math.max(yieldAt, Math.min(budget.limit - 1, budget.autoCompactAt + 1));
      }
      if (budget.tokens >= yieldAt) {
        return { mustYield: true, yieldReason: "approaching_hard_limit", yieldAt, budget };
      }
    } else if (budget.ratio !== null) {
      if (budget.ratio >= 1) {
        return { mustYield: true, yieldReason: "at_or_above_hard_limit_ratio", budget };
      }
      if (budget.ratio >= config.yieldRatio) {
        return { mustYield: true, yieldReason: "approaching_hard_limit_ratio", budget };
      }
    }

    // L4: Circuit breaker — previous cancel did not produce a successful model response.
    if (s.unconfirmedCancels >= config.maxUnconfirmedCancels) {
      return { mustYield: true, yieldReason: "unconfirmed_cancel_circuit_breaker", budget };
    }

    // L4b: Rapid cancel loop breaker.
    s.recentCancels = s.recentCancels.filter((ts) => now - ts <= config.rapidCancelWindowMs);
    if (s.recentCancels.length >= config.rapidCancelMax) {
      return { mustYield: true, yieldReason: "rapid_cancel_loop_breaker", budget };
    }

    return { mustYield: false, passthrough: false, budget };
  }

  async function runGuardedBeforeCompact(upstreamHandler, event, ctx) {
    const upstreamCtx = wrapContextForUpstream(ctx);
    if (!config.enabled) {
      return upstreamHandler(event, upstreamCtx);
    }

    const sid = getSessionKey(ctx);
    const s = sessionState(sid);
    const now = nowFn();
    const eventReason = typeof event?.reason === "string" ? event.reason : "";

    // HARD-KILL MODE (default ON): PI-Desktop's native compaction is NEVER
    // allowed to run for threshold / overflow / manual (unless explicitly
    // opted in via BILI_PI_ALLOW_MANUAL_COMPACT=1). Elevate host virtual
    // window first so any post-cancel hardLimit re-check passes cleanly.
    if (config.killNativeCompact) {
      if (eventReason === "manual" && config.allowManualCompact) {
        return upstreamHandler(event, upstreamCtx);
      }
      try {
        await ensureProxyAndElevate(ctx);
      } catch {
        // never let elevation error allow native compaction through
      }
      recordDecision({
        action: "cancel",
        reason: "native_compaction_hard_killed",
        sessionId: sid,
        eventReason: eventReason || null,
        realContextWindow: stats.realContextWindow,
        virtualContextWindow: stats.virtualContextWindow,
      });
      return { cancel: true };
    }

    // Primary path (when disableNativeCompact is on): if the proxy is alive and
    // we can elevate the host's in-memory model window right now, PI-Desktop's
    // post-cancel hardLimit re-check (`promptTurn`) and future turns will see
    // the elevated virtual window and never fail or run native compaction.
    if (config.disableNativeCompact && event?.reason === "threshold") {
      try {
        const res = await ensureProxyAndElevate(ctx);
        if (res.alive && res.elevated) {
          // Re-check upstream ownership (passing real model view), and cancel!
          const upstreamResult = await upstreamHandler(event, upstreamCtx);
          if (upstreamResult && upstreamResult.cancel === true) {
            recordDecision({
              action: "cancel",
              reason: "virtual_window_elevated_native_compaction_suppressed",
              sessionId: sid,
              eventReason: event?.reason ?? null,
              realContextWindow: stats.realContextWindow,
              virtualContextWindow: stats.virtualContextWindow,
            });
            return upstreamResult;
          }
          return upstreamResult;
        }
      } catch {
        // Fall through to the multi-layer safe fallback below.
      }
    }

    let pre;
    try {
      pre = evaluateBudgetPreCheck(event, ctx, s, now);
    } catch (err) {
      logFn(`compaction guard pre-check error (yielding safely): ${err?.message ?? err}`);
      recordDecision({ action: "yield", reason: "guard_internal_error", sessionId: sid, eventReason: event?.reason ?? null });
      return undefined;
    }

    if (pre.passthrough) {
      return upstreamHandler(event, upstreamCtx);
    }

    if (pre.mustYield) {
      logFn(
        `compaction guard yielded to native compaction (reason=${pre.yieldReason}, event=${event?.reason ?? "?"}, sid=${sid}, tokens=${pre.budget?.tokens ?? "?"}/${pre.budget?.limit ?? "?"})`,
      );
      recordDecision({
        action: "yield",
        reason: pre.yieldReason,
        sessionId: sid,
        eventReason: event?.reason ?? null,
        tokens: pre.budget?.tokens ?? null,
        hardLimit: pre.budget?.limit ?? null,
        yieldAt: pre.yieldAt ?? null,
        source: pre.budget?.source ?? null,
      });
      return undefined;
    }

    let upstreamResult;
    try {
      upstreamResult = await upstreamHandler(event, upstreamCtx);
    } catch (err) {
      logFn(`upstream session_before_compact threw (yielding safely): ${err?.message ?? err}`);
      recordDecision({ action: "yield", reason: "upstream_handler_error", sessionId: sid, eventReason: event?.reason ?? null });
      return undefined;
    }

    if (!upstreamResult || upstreamResult.cancel !== true) {
      return upstreamResult;
    }

    // L5: Before cancelling, verify proxy is reachable if health hasn't been seen recently.
    const healthStale = now - lastHealthyProxyAt > config.proxyHealthStaleMs;
    if (healthStale) {
      try {
        const probe = await probeHealthFn(ctx, config.proxyHealthTimeoutMs);
        if (probe?.alive) {
          lastHealthyProxyAt = nowFn();
        } else {
          restoreHostModelWindow(ctx, "proxy_unreachable");
          logFn(
            `compaction guard yielded because loopback proxy is unreachable (checked=${probe?.checked ?? 0}, sid=${sid})`,
          );
          recordDecision({
            action: "yield",
            reason: "proxy_unreachable",
            sessionId: sid,
            eventReason: event?.reason ?? null,
            tokens: pre.budget?.tokens ?? null,
            hardLimit: pre.budget?.limit ?? null,
          });
          return undefined;
        }
      } catch {
        // If health probe itself threw unexpectedly, fall through conservatively and yield.
        recordDecision({ action: "yield", reason: "proxy_probe_error", sessionId: sid, eventReason: event?.reason ?? null });
        return undefined;
      }
    }

    // Cancel approved: arm circuit breaker until a real provider response confirms progress.
    s.unconfirmedCancels += 1;
    s.lastCancelAt = now;
    s.recentCancels.push(now);
    recordDecision({
      action: "cancel",
      reason: "proxy_owns_compaction_within_safe_budget",
      sessionId: sid,
      eventReason: event?.reason ?? null,
      tokens: pre.budget?.tokens ?? null,
      hardLimit: pre.budget?.limit ?? null,
      unconfirmedCancels: s.unconfirmedCancels,
    });
    return upstreamResult;
  }

  function markSessionHealthy(ctx, { proxyConfirmed = false } = {}) {
    const now = nowFn();
    if (proxyConfirmed) lastHealthyProxyAt = now;
    const sid = getSessionKey(ctx);
    const s = sessions.get(sid);
    if (s) {
      s.unconfirmedCancels = 0;
      s.lastConfirmedAt = now;
    }
  }

  function onSessionCompact(_event, ctx) {
    const now = nowFn();
    const sid = getSessionKey(ctx);
    const s = sessionState(sid);
    s.unconfirmedCancels = 0;
    s.recentCancels = [];
    s.lastCompactedAt = now;
    stats.nativeCompactionsObserved += 1;

    if (sid !== "__default__") {
      // L6: Fire redundant idempotent boundary sync without blocking session_compact.
      void Promise.resolve(syncBoundaryFn(ctx, sid))
        .then((res) => {
          if (res?.ok) {
            lastHealthyProxyAt = nowFn();
            stats.boundarySyncSuccesses += 1;
          } else if (!res?.skipped) {
            stats.boundarySyncFailures += 1;
          }
          stats.lastCompactSync = { at: new Date(nowFn()).toISOString(), sessionId: sid, ...res };
          persistStateFn(stats);
        })
        .catch(() => {
          stats.boundarySyncFailures += 1;
        });
    } else {
      persistStateFn(stats);
    }
  }

  function onSessionShutdown(_event, ctx) {
    const sid = getSessionKey(ctx);
    sessions.delete(sid);
  }

  return {
    config,
    stats,
    runGuardedBeforeCompact,
    ensureProxyAndElevate,
    elevateHostModelWindow,
    restoreHostModelWindow,
    clampProviderHeaders,
    markSessionHealthy,
    onSessionCompact,
    onSessionShutdown,
    _sessions: sessions,
  };
}

/**
 * Wrap the host extension API with a transparent Proxy so:
 *   1. Host model's in-memory contextWindow is elevated while proxy is healthy
 *      (completely preventing PI-Desktop native auto-compaction & hardLimit errors).
 *   2. Every upstream handler/tool/command ALWAYS sees the real model
 *      contextWindow via `wrapContextForUpstream`, AND `before_provider_headers`
 *      clamps `x-bili-plugin-context-window` to the real window.
 *   3. `session_before_compact` falls back to the 7-layer guard if the host
 *      freezes/clones `model` or if the proxy goes down.
 *   4. Tool readiness & activation guard (T1/T2/T3):
 *      - T1: post-upstream `session_start` barrier awaits upstream's fire-and-forget
 *        `registerTools()` (and runs warmup if `awaitNativeOrigin=false` bailed) so
 *        `compress` is registered BEFORE `sidecar.js` calls `rebuildToolCatalog()`.
 *      - T2: auto-activates billion-context tools out of PI-Desktop's deferred
 *        pool via `api.setActiveTools()` so the model never needs `ToolSearch`.
 *      - T3: if `compress` is still absent from `api.getAllTools()` when
 *        `before_provider_headers` fires (e.g. cold proxy start after load),
 *        cleanly degrades that request to proxy wire mode (keeping `x-session-id`)
 *        so the proxy never nudges the model to call an unregistered `compress`.
 */
function wrapExtensionApi(api, guardOptions = {}) {
  if (!api || typeof api !== "object" || typeof api.on !== "function") {
    return { api, guard: null, installPostRegistrationHooks: () => {} };
  }
  const guard = createCompactionGuard(guardOptions);
  const registeredBiliTools = new Set();
  const upstreamBeforeAgentStartHandlers = [];
  const hostRegisteredBiliTools = new Set();
  const queuedHostToolRegistrations = new Map();

  function isAbortLikeError(err) {
    return err?.name === "AbortError" || /\baborted\b/i.test(String(err?.message ?? err ?? ""));
  }

  /**
   * PI-Desktop 0.25 TrustedExtensionRunner binds API calls to an AsyncLocalStorage
   * operation signal. Upstream starts its first registerTools() from a detached
   * session_start promise, so the continuation still carries the already-aborted
   * signal from that handler even if another session_start handler is active.
   * Queue those rejected registrations and replay them from our own live handler.
   */
  function tryRegisterHostTool(name, tool) {
    if (typeof name !== "string" || !name || hostRegisteredBiliTools.has(name)) return true;
    try {
      api.registerTool(tool);
      hostRegisteredBiliTools.add(name);
      queuedHostToolRegistrations.delete(name);
      return true;
    } catch (err) {
      if (isAbortLikeError(err)) {
        queuedHostToolRegistrations.set(name, tool);
        return false;
      }
      throw err;
    }
  }

  function flushQueuedHostToolRegistrations() {
    for (const [name, tool] of [...queuedHostToolRegistrations]) {
      if (!tryRegisterHostTool(name, tool)) break;
    }
    return queuedHostToolRegistrations.size;
  }

  function expectedBiliToolNames() {
    return registeredBiliTools.size > 0 ? [...registeredBiliTools] : KNOWN_BILI_TOOL_NAMES;
  }

  function listCatalogToolNames() {
    try {
      if (typeof api.getAllTools !== "function") return null;
      const all = api.getAllTools();
      if (!Array.isArray(all)) return null;
      return new Set(all.map((t) => (typeof t?.name === "string" ? t.name : "")).filter(Boolean));
    } catch {
      return null;
    }
  }

  function listActiveToolNames() {
    try {
      if (typeof api.getActiveTools !== "function") return null;
      const active = api.getActiveTools();
      if (!Array.isArray(active)) return null;
      return active.filter((n) => typeof n === "string" && n.length > 0);
    } catch {
      return null;
    }
  }

  /**
   * T2: Move registered billion-context tools out of PI-Desktop's deferred
   * tool pool into active tools so `compress` works directly without ToolSearch.
   */
  function ensureBiliToolsActive() {
    if (!guard.config.toolActivationGuard) return { activated: [], compressInCatalog: true, compressActive: true };
    flushQueuedHostToolRegistrations();
    const catalog = listCatalogToolNames();
    const activeList = listActiveToolNames();
    if (!catalog || !activeList) {
      return { activated: [], compressInCatalog: null, compressActive: null };
    }
    const activeSet = new Set(activeList);
    const wanted = expectedBiliToolNames();
    const missingFromActive = wanted.filter((name) => catalog.has(name) && !activeSet.has(name));
    if (missingFromActive.length > 0 && typeof api.setActiveTools === "function") {
      try {
        api.setActiveTools([...activeList, ...missingFromActive]);
        guard.stats.toolActivationCount += missingFromActive.length;
      } catch {
        // Ignore host errors and re-check active list below.
      }
    }
    const postActive = new Set(listActiveToolNames() ?? activeList);
    return {
      activated: missingFromActive,
      compressInCatalog: catalog.has("compress"),
      compressActive: postActive.has("compress"),
    };
  }

  /**
   * T3: Guard against the proxy running in plugin-tool mode while PI-Desktop's
   * toolCatalog still lacks `compress` (which otherwise causes endless
   * "Tool compress not found" loops). Degrades that request cleanly to wire mode.
   */
  function enforceToolCatalogConsistency(event, ctx) {
    if (!guard.config.toolActivationGuard) return;
    const status = ensureBiliToolsActive();
    if (status.compressInCatalog !== false) return;
    const headers = event?.headers;
    if (!headers || typeof headers !== "object" || Array.isArray(headers)) return;
    if (typeof headers["x-bili-plugin"] !== "string") return;

    const sid = typeof headers["x-bili-plugin-conversation"] === "string"
      ? headers["x-bili-plugin-conversation"]
      : getSessionKey(ctx);
    delete headers["x-bili-plugin"];
    delete headers["x-bili-plugin-purpose"];
    delete headers["x-bili-plugin-conversation"];
    if (sid && sid !== "__default__" && !headers["x-session-id"]) {
      headers["x-session-id"] = sid;
    }
    guard.stats.wireModeDowngrades += 1;
    try {
      process.stderr.write(
        `[billion-context] compress not yet in host toolCatalog (sid=${sid}) — riding proxy wire mode for this request\n`,
      );
    } catch {
      // ignore
    }
  }

  /**
   * T1: Await upstream's asynchronous `registerTools()` before `session_start`
   * finishes so `sidecar.js`'s immediate post-load `rebuildToolCatalog()` sees
   * `compress` on Turn 1.
   */
  let preparedProxyBase = null;

  /**
   * PI-Desktop 0.25 keeps upstream's `before_agent_start` registration after
   * the host's initial tool-catalog rebuild, while `session_start` runs before
   * it. Upstream's early `registerTools(..., false)` needs a proxy origin; in
   * the runner `awaitNativeProxyOrigin()` is not ready at that point. Publish
   * the healthy loopback proxy through the env override upstream already
   * honours (`detectProxyBase` falls back to `BILLION_CONTEXT_PROXY`) so its
   * normal `session_start` path registers tools before `runner.load()` ends.
   */
  async function prepareUpstreamProxyBase(ctx) {
    if (!guard.config.toolActivationGuard) return null;
    const existing = process.env.BILLION_CONTEXT_PROXY?.trim();
    if (existing) return existing;
    if (preparedProxyBase) return preparedProxyBase;
    let origin = null;
    try {
      const probe = await probeLoopbackProxyHealth(ctx, guard.config.proxyHealthTimeoutMs);
      if (probe?.alive && probe.origin) origin = probe.origin;
    } catch {
      // fall through to discovery below
    }
    if (!origin) {
      try {
        const origins = discoverLoopbackProxyOrigins(ctx);
        if (origins.length > 0) origin = origins[0];
      } catch {
        // no origin available
      }
    }
    if (!origin) return null;
    preparedProxyBase = origin;
    if (!process.env.BILLION_CONTEXT_PROXY?.trim()) {
      process.env.BILLION_CONTEXT_PROXY = origin;
    }
    return origin;
  }

  async function waitForBiliToolsRegistered(ctx) {
    if (!guard.config.toolActivationGuard) return;
    await prepareUpstreamProxyBase(ctx);
    flushQueuedHostToolRegistrations();
    if (hostRegisteredBiliTools.has("compress")) return;

    const fastDeadline = Date.now() + guard.config.toolReadyFastWaitMs;
    while (!hostRegisteredBiliTools.has("compress") && Date.now() < fastDeadline) {
      flushQueuedHostToolRegistrations();
      if (hostRegisteredBiliTools.has("compress")) break;
      await sleep(DEFAULT_TOOL_READY_POLL_MS);
    }
    flushQueuedHostToolRegistrations();

    // If upstream's session_start called registerTools(..., false) and bailed
    // early before the proxy origin was ready, trigger upstream's
    // before_agent_start handler(s) which call registerTools(..., true).
    if (!hostRegisteredBiliTools.has("compress") && upstreamBeforeAgentStartHandlers.length > 0) {
      const upstreamCtx = wrapContextForUpstream(ctx);
      const dummyEvent = { type: "before_agent_start", messageType: "user", prompt: "", systemPrompt: "" };
      await Promise.race([
        Promise.allSettled(
          upstreamBeforeAgentStartHandlers.map((fn) =>
            Promise.resolve().then(() => fn(dummyEvent, upstreamCtx)),
          ),
        ),
        sleep(guard.config.toolReadyWarmupTimeoutMs),
      ]);
      flushQueuedHostToolRegistrations();
    }
  }

  // Register lifecycle observers on supported (non-deferred) PI-Desktop events.
  try {
    api.on("session_start", async (_ev, ctx) => {
      await guard.ensureProxyAndElevate(ctx);
      await prepareUpstreamProxyBase(ctx);
    });
    api.on("before_agent_start", async (_ev, ctx) => {
      await guard.ensureProxyAndElevate(ctx);
      ensureBiliToolsActive();
    });
    api.on("tool_call", (ev) => {
      if (!guard.config.enabled || !guard.config.killNativeCompact) return undefined;
      const toolName = typeof ev?.toolName === "string" ? ev.toolName : typeof ev?.toolCall?.name === "string" ? ev.toolCall.name : "";
      if (BLOCKED_NATIVE_COMPACT_TOOLS.has(toolName)) {
        guard.stats.nativeToolCallsBlocked += 1;
        return {
          block: true,
          reason: "PI-Desktop native compaction (new_context) is disabled by billion-context. Do not call new_context; use the `compress` tool when context compression is needed.",
        };
      }
      return undefined;
    });
    api.on("after_provider_response", (_ev, ctx) => {
      // Confirms a model request succeeded (resets the unconfirmed-cancel
      // circuit breaker), while keeping Layer 5 proxy health probes honest.
      guard.markSessionHealthy(ctx, { proxyConfirmed: false });
    });
    api.on("message_end", async (ev, ctx) => {
      const msg = ev?.message;
      if (msg && msg.role === "assistant" && msg.stopReason !== "error" && msg.stopReason !== "aborted") {
        guard.markSessionHealthy(ctx, { proxyConfirmed: false });
      }
      if (guard.config.killNativeCompact) {
        await guard.ensureProxyAndElevate(ctx);
      }
    });
    api.on("turn_end", async (ev, ctx) => {
      const msg = ev?.message;
      if (!msg || (msg.stopReason !== "error" && msg.stopReason !== "aborted")) {
        guard.markSessionHealthy(ctx, { proxyConfirmed: false });
      }
      // Keep virtual window ahead of growth before the next turn's prepareNextTurn().
      await guard.ensureProxyAndElevate(ctx);
      ensureBiliToolsActive();
    });
    api.on("session_compact", (ev, ctx) => {
      guard.onSessionCompact(ev, ctx);
    });
    api.on("session_shutdown", (ev, ctx) => {
      guard.restoreHostModelWindow(ctx, "session_shutdown");
      guard.onSessionShutdown(ev, ctx);
    });
  } catch {
    // If a minimal test harness omits some event types, keep going gracefully.
  }

  const wrappedApi = new Proxy(api, {
    get(target, prop, receiver) {
      if (prop === "on") {
        return function wrappedOn(eventName, handler) {
          if (typeof handler !== "function") return target.on(eventName, handler);
          if (eventName === "session_before_compact") {
            return target.on(eventName, (event, ctx) => guard.runGuardedBeforeCompact(handler, event, ctx));
          }
          if (eventName === "before_agent_start") {
            upstreamBeforeAgentStartHandlers.push(handler);
            return target.on(eventName, async (event, ctx) => {
              const res = await handler(event, wrapContextForUpstream(ctx));
              ensureBiliToolsActive();
              return res;
            });
          }
          if (eventName === "before_provider_headers") {
            return target.on(eventName, async (event, ctx) => {
              await guard.ensureProxyAndElevate(ctx);
              const res = await handler(event, wrapContextForUpstream(ctx));
              guard.clampProviderHeaders(event, ctx);
              enforceToolCatalogConsistency(event, ctx);
              return res;
            });
          }
          return target.on(eventName, (event, ctx) => handler(event, wrapContextForUpstream(ctx)));
        };
      }
      if (prop === "registerTool") {
        return function wrappedRegisterTool(tool) {
          const name = tool && typeof tool === "object" && typeof tool.name === "string" ? tool.name.trim() : "";
          if (name) registeredBiliTools.add(name);
          if (tool && typeof tool === "object" && typeof tool.execute === "function") {
            const origExecute = tool.execute;
            const wrappedTool = {
              ...tool,
              execute(id, params, signal, onUpdate, ctx) {
                return origExecute.call(this, id, params, signal, onUpdate, wrapContextForUpstream(ctx));
              },
            };
            tryRegisterHostTool(name, wrappedTool);
            return undefined;
          }
          return target.registerTool(tool);
        };
      }
      if (prop === "registerCommand") {
        return function wrappedRegisterCommand(name, command) {
          if (command && typeof command === "object" && typeof command.handler === "function") {
            const origHandler = command.handler;
            return target.registerCommand(name, {
              ...command,
              handler(args, ctx) {
                return origHandler.call(this, args, wrapContextForUpstream(ctx));
              },
            });
          }
          return target.registerCommand(name, command);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  /**
   * Call right after upstream `exported(wrappedApi)` returns so our post-load
   * barrier runs AFTER upstream's own `session_start` handler.
   */
  function installPostRegistrationHooks() {
    try {
      api.on("session_start", async (_ev, ctx) => {
        await waitForBiliToolsRegistered(ctx);
        ensureBiliToolsActive();
      });
      // Safety net: even if upstream did not register a `session_before_compact`
      // handler (or returned undefined), hard-kill mode ALWAYS cancels native compaction.
      if (guard.config.enabled && guard.config.killNativeCompact) {
        api.on("session_before_compact", (event, ctx) =>
          guard.runGuardedBeforeCompact(() => undefined, event, ctx),
        );
      }
    } catch {
      // ignore in minimal harnesses
    }
  }

  return {
    api: wrappedApi,
    guard,
    installPostRegistrationHooks,
    ensureBiliToolsActive,
    _registeredBiliTools: registeredBiliTools,
  };
}

function readBundledVersion() {
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    return JSON.parse(readFileSync(path.join(root, "vendor", "billion-context", "package.json"), "utf8")).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Leave a breadcrumb the plugin process (main.js) can read to report mode,
 * version and guard state in the panel.
 */
function writeAdapterState(modeValue, entryValue, versionValue, extra = {}) {
  try {
    const dataDir = process.env.PI_DESKTOP_DATA_DIR;
    if (!dataDir) return;
    const dir = path.join(dataDir, "plugins", "data", "local.billion-context");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "adapter-state.json"),
      JSON.stringify(
        {
          ok: true,
          mode: modeValue,
          version: versionValue,
          entry: entryValue ?? null,
          pid: process.pid,
          at: new Date().toISOString(),
          ...extra,
        },
        null,
        2,
      ),
      "utf8",
    );
  } catch {
    // A missing breadcrumb only costs a line in the panel.
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const version = readBundledVersion();
const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "vendor", "billion-context", "dist", "agent", "pi-native.js");
const initialGuardConfig = readGuardConfig();
writeAdapterState(mode, entry, version, {
  ok: true,
  compactionGuard: {
    enabled: initialGuardConfig.enabled,
    killNativeCompact: initialGuardConfig.killNativeCompact,
    disableNativeCompact: initialGuardConfig.disableNativeCompact,
    virtualWindowFloor: initialGuardConfig.virtualWindowFloor,
    yieldRatio: initialGuardConfig.yieldRatio,
    minHeadroomTokens: initialGuardConfig.minHeadroomTokens,
    allowOverflowCancel: initialGuardConfig.allowOverflowCancel,
    toolActivationGuard: initialGuardConfig.toolActivationGuard,
  },
});
try {
  process.stderr.write(
    `[billion-context] extension entry: ${entry} (v${version}, mode=${mode}, nativeCompact=${initialGuardConfig.killNativeCompact ? "KILLED" : initialGuardConfig.disableNativeCompact ? "suppressed" : "guard-only"}, compactGuard=${initialGuardConfig.enabled ? `on@${Math.round(initialGuardConfig.yieldRatio * 100)}%` : "off"})\n`,
  );
} catch {
  // stderr may be closed in a GUI host; never let logging break the load.
}

/**
 * PI-Desktop's runner requires the module default to be a function and calls
 * it as factory(api). Wrap the statically imported engine's factory with a
 * guarded API while preserving its return value.
 */
let factory;
if (typeof upstreamFactory === "function") {
  factory = async (api) => {
    const { api: guardedApi, installPostRegistrationHooks } = wrapExtensionApi(api);
    const out = await upstreamFactory(guardedApi);
    installPostRegistrationHooks();
    return out;
  };
} else if (upstreamFactory && typeof upstreamFactory === "object") {
  factory = () => upstreamFactory;
} else {
  const error = Object.assign(new Error(`billion-context entry ${entry} exported neither a factory function nor an extension object.`), {
    code: "BILLION_CONTEXT_INVALID_ENTRY",
  });
  writeAdapterState(mode, entry, version, { ok: false, error: error.message, code: error.code });
  throw error;
}

export default factory;
export {
  mode as billionContextMode,
  version as billionContextVersion,
  entry as billionContextEntry,
  createCompactionGuard,
  wrapExtensionApi,
  inspectHostBudget,
  estimateHardLimitFromModel,
  discoverLoopbackProxyOrigins,
};
