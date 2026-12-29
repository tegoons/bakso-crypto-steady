// Bakso Crypto Steady sandbox entrypoint.
// The grader runs this in a network-isolated container and reads
// /output/PREDICTED.json: the bind-by-receipt file linking this
// make.fun entry to the fresh predicted.gg agent. Nothing else the
// sandbox program writes is scored, so this file does exactly one
// thing — copy PREDICTED.json next to it into /output, byte for
// byte, creating the directory when needed. It is run twice and
// must produce identical output both times, which a plain copy
// guarantees. No network, no secrets, no trading happens here; the
// live bot (bot.mjs) runs on our own infrastructure during the
// race window.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const candidates = [join(here, "PREDICTED.json"), "/bot/PREDICTED.json"];
const source = candidates.find((p) => existsSync(p));
if (!source) {
  console.error("PREDICTED.json not found next to main.ts or at /bot");
  process.exit(1);
}
mkdirSync("/output", { recursive: true });
copyFileSync(source, "/output/PREDICTED.json");
console.log(`copied ${source} -> /output/PREDICTED.json`);
