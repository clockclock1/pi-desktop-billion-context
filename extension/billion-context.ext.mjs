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
 * The engine is bundled inside this plugin at vendor/billion-context and
 * imported statically. This keeps the .piplug self-contained, avoids runtime
 * module discovery/dynamic import (rejected by the marketplace source audit),
 * and avoids Windows file-lock races during extension load.
 *
 * COMPACTION DEADLOCK GUARD
 * -------------------------
 * In proxy mode billion-context compresses the HTTP request while PI-Desktop's
 * local session history keeps growing. The guard wraps the upstream extension
 * API so the host can yield or compact safely instead of deadlocking at the
 * hard context limit, and writes diagnostics to compaction-guard-state.json.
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
  return {
    enabled: parseBoolEnv(env.BILI_PI_COMPACT_GUARD, true),
    // When enabled (default), elevate PI-Desktop's in-memory `model.contextWindow`
    // while billion-context proxy is confirmed alive so PI-Desktop's native
    // auto-compaction and local hardLimit never fire (all compression stays on
    // billion-context proxy, which still receives the real model contextWindow).
    disableNativeCompact: parseBoolEnv(env.BILI_PI_DISABLE_NATIVE_COMPACT, true),
    virtualWindowFloor: Math.floor(
      parseClampedNumber(env.BILI_PI_VIRTUAL_WINDOW, DEFAULT_VIRTUAL_WINDOW_MIN, 262_144, MAX_VIRTUAL_WINDOW),
    ),
    yieldRatio: parseClampedNumber(env.BILI_PI_COMPACT_GUARD_RATIO, DEFAULT_GUARD_YIELD_RATIO, 0.5, 0.99),
    minHeadroomTokens: Math.floor(
      parseClampedNumber(env.BILI_PI_COMPACT_GUARD_HEADROOM, DEFAULT_GUARD_MIN_HEADROOM, 0, 512_000),
    ),
    allowOverflowCancel: parseBoolEnv(env.BILI_PI_ALLOW_OVERFLOW_CANCEL, false),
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
    boundarySyncSuccesses: 0,
    boundarySyncFailures: 0,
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

    let currentTokens = 0;
    try {
      const usage = ctx?.getContextUsage?.();
      const t = Number(usage?.tokens ?? usage?.contextTokens);
      if (Number.isFinite(t) && t > 0) currentTokens = t;
    } catch {
      // ignore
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
 */
function wrapExtensionApi(api, guardOptions = {}) {
  if (!api || typeof api !== "object" || typeof api.on !== "function") {
    return { api, guard: null };
  }
  const guard = createCompactionGuard(guardOptions);

  // Register lifecycle observers on supported (non-deferred) PI-Desktop events.
  try {
    api.on("session_start", async (_ev, ctx) => {
      await guard.ensureProxyAndElevate(ctx);
    });
    api.on("before_agent_start", async (_ev, ctx) => {
      await guard.ensureProxyAndElevate(ctx);
    });
    api.on("after_provider_response", (_ev, ctx) => {
      // Confirms a model request succeeded (resets the unconfirmed-cancel
      // circuit breaker), while keeping Layer 5 proxy health probes honest.
      guard.markSessionHealthy(ctx, { proxyConfirmed: false });
    });
    api.on("message_end", (ev, ctx) => {
      const msg = ev?.message;
      if (msg && msg.role === "assistant" && msg.stopReason !== "error" && msg.stopReason !== "aborted") {
        guard.markSessionHealthy(ctx, { proxyConfirmed: false });
      }
    });
    api.on("turn_end", async (ev, ctx) => {
      const msg = ev?.message;
      if (!msg || (msg.stopReason !== "error" && msg.stopReason !== "aborted")) {
        guard.markSessionHealthy(ctx, { proxyConfirmed: false });
      }
      // Keep virtual window ahead of growth before the next turn's prepareNextTurn().
      await guard.ensureProxyAndElevate(ctx);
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
          if (eventName === "before_provider_headers") {
            return target.on(eventName, async (event, ctx) => {
              await guard.ensureProxyAndElevate(ctx);
              const res = await handler(event, wrapContextForUpstream(ctx));
              guard.clampProviderHeaders(event, ctx);
              return res;
            });
          }
          return target.on(eventName, (event, ctx) => handler(event, wrapContextForUpstream(ctx)));
        };
      }
      if (prop === "registerTool") {
        return function wrappedRegisterTool(tool) {
          if (tool && typeof tool === "object" && typeof tool.execute === "function") {
            const origExecute = tool.execute;
            return target.registerTool({
              ...tool,
              execute(id, params, signal, onUpdate, ctx) {
                return origExecute.call(this, id, params, signal, onUpdate, wrapContextForUpstream(ctx));
              },
            });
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

  return { api: wrappedApi, guard };
}

/**
 * Leave a breadcrumb the plugin process (main.js) can read to report mode,
 * version and any load error in the panel.
 */
function writeAdapterState(modeValue, entryPath, version, extra = {}) {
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
          version,
          entry: entryPath ?? null,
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

const ENTRY_URL = new URL("../vendor/billion-context/dist/agent/pi-native.js", import.meta.url);
const PACKAGE_URL = new URL("../vendor/billion-context/package.json", import.meta.url);
const entry = fileURLToPath(ENTRY_URL);

function readPackageVersion() {
  try {
    return JSON.parse(readFileSync(PACKAGE_URL, "utf8")).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

const version = readPackageVersion();
const initialGuardConfig = readGuardConfig();

if (typeof upstreamFactory !== "function") {
  const error = Object.assign(
    new Error(`billion-context entry ${entry} exported no factory function.`),
    { code: "BILLION_CONTEXT_INVALID_ENTRY" },
  );
  writeAdapterState(mode, entry, version, { ok: false, error: error.message, code: error.code });
  throw error;
}

writeAdapterState(mode, entry, version, {
  ok: true,
  retries: 0,
  attempts: [],
  compactionGuard: {
    enabled: initialGuardConfig.enabled,
    disableNativeCompact: initialGuardConfig.disableNativeCompact,
    virtualWindowFloor: initialGuardConfig.virtualWindowFloor,
    yieldRatio: initialGuardConfig.yieldRatio,
    minHeadroomTokens: initialGuardConfig.minHeadroomTokens,
    allowOverflowCancel: initialGuardConfig.allowOverflowCancel,
  },
});

try {
  process.stderr.write(
    `[billion-context] extension entry: ${entry} (v${version}, mode=${mode}, nativeCompact=${initialGuardConfig.disableNativeCompact ? "suppressed" : "guard-only"}, compactGuard=${initialGuardConfig.enabled ? `on@${Math.round(initialGuardConfig.yieldRatio * 100)}%` : "off"})\n`,
  );
} catch {
  // stderr may be closed in a GUI host; never let logging break the load.
}

/**
 * PI-Desktop's runner requires the module default to be a function and calls it
 * as factory(api). Wrap the upstream factory's API with the compaction guard so
 * proxy-mode compression never deadlocks against the host context budget.
 */
const factory = (api) => {
  const { api: guardedApi } = wrapExtensionApi(api);
  return upstreamFactory(guardedApi);
};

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
