/**
 * Standalone production bundle of the web client.
 *
 * The server already bundles the client on demand while it runs (so edits show up on a
 * refresh); this script exists for CI and for catching bundling errors without booting
 * the server. It mirrors the server's Bun.build options, but minified.
 *
 *   bun run build:web
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUILD_ID, BUNDLE_DIR, VERSION, WEB_DIR } from "../server/src/config.ts";

const ENTRY = join(WEB_DIR, "src", "main.ts");

const build = await Bun.build({
  entrypoints: [ENTRY],
  target: "browser",
  minify: true,
  sourcemap: "none",
  define: { __MOUSA_VERSION__: JSON.stringify(VERSION), __MOUSA_BUILD__: JSON.stringify(BUILD_ID) },
});

if (!build.success) {
  for (const message of build.logs) console.error(message.message);
  process.exit(1);
}

const output = build.outputs[0];
if (!output) {
  console.error("build produced no output");
  process.exit(1);
}

const js = await output.text();
mkdirSync(BUNDLE_DIR, { recursive: true });
const target = join(BUNDLE_DIR, "app.js");
writeFileSync(target, js);

const kb = (js.length / 1024).toFixed(1);
console.log(`web bundle: ${target} (${kb} KB)`);
