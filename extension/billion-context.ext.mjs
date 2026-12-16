/**
 * PI-Desktop trusted-extension entry for billion-context.
 *
 * PI-Desktop loads ordinary Pi extension modules through
 * `contributes.agentExtensions`. The upstream package publishes its pi
 * extension as `dist/agent/pi-native.js`, whose default export is the factory
 * returned by `createBiliPlugin()`. PI-Desktop's TrustedExtensionRunner calls
 * that default export as `factory(api)`, so the upstream factory is passed
 * straight through.
 *
 * WHY PROXY MODE IS FORCED
 * ------------------------
 * `dist/agent/pi-native.js` picks its transport from `planNativePi(env, ...)`
 * while the module evaluates. Its "inline" mode needs the pi-SDK session
 * branch APIs (`getBranch`, `getEntries`, `getLeafId`), which PI-Desktop's
 * TrustedExtensionRunner stubs out. Proxy mode hands compression to a real
 * loopback proxy process, which needs none of those host APIs.
 *
 * Therefore `proxy-env.mjs` runs first as a side-effect import and defaults
 * `BILI_PI_INLINE` to "0". Explicit user overrides (inline on, attach origin,
 * disable) are preserved there.
 *
 * The engine is bundled in this package at `vendor/billion-context` and is
 * referenced by a static relative import so the plugin is self-contained and
 * the marketplace source audit sees no runtime module loading.
 */
import { mode } from "./proxy-env.mjs";
import upstreamFactory from "../vendor/billion-context/dist/agent/pi-native.js";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

/**
 * Leave a breadcrumb the plugin process (main.js) can read to report mode,
 * version and any load error in the panel.
 */
function writeAdapterState(version, extra = {}) {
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
          mode,
          version,
          entry,
          pid: process.pid,
          at: new Date().toISOString(),
          bundled: true,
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

if (typeof upstreamFactory !== "function") {
  const error = Object.assign(
    new Error(`billion-context entry ${entry} exported no factory function.`),
    { code: "BILLION_CONTEXT_INVALID_ENTRY" },
  );
  writeAdapterState("unknown", { ok: false, error: error.message, code: error.code });
  throw error;
}

const version = readPackageVersion();
writeAdapterState(version, { ok: true });

try {
  process.stderr.write(`[billion-context] extension entry: ${entry} (v${version}, mode=${mode})\n`);
} catch {
  // stderr may be closed in a GUI host; never let logging break the load.
}

export default upstreamFactory;
export { mode as billionContextMode, version as billionContextVersion, entry as billionContextEntry };
