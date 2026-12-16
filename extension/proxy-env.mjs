/**
 * Set proxy-mode environment flags BEFORE the bundled upstream entry is
 * evaluated. ESM evaluates static imports in source order, so the extension
 * imports this side-effect module before the vendor engine.
 *
 * PI-Desktop's TrustedExtensionRunner stubs out the pi session branch APIs
 * that upstream's inline mode needs, so proxy mode is the default here.
 */
const env = process.env;

function decideMode() {
  if (env.BILI_NATIVE_PI === "0" || env.BILLION_CONTEXT_PLUGIN === "0") return "disabled";
  if (env.BILLION_CONTEXT_ATTACH?.trim() || env.BILLION_CONTEXT_PROXY?.trim()) return "attach";
  const inline = env.BILI_PI_INLINE?.trim().toLowerCase();
  if (inline === "1" || inline === "true" || inline === "yes" || inline === "on") return "inline";
  env.BILI_PI_INLINE = "0";
  return "spawn";
}

export const mode = decideMode();
