// TDM-100's test process: `usage-alloc.mjs <outDir> <mb> [child <mb>]`.
// Fills <mb> MB of memory (every page written, so it is resident), writes its
// own RSS in bytes to <outDir>/<pid>.rss, and holds it. The RSS is what `ps`
// says of this one process (on macOS node's memoryUsage().rss reads ~30 MB
// lower than ps does for the same process). With `child <mb>` it first
// starts itself again as a grandchild holding that much, and ends once the
// grandchild has ended. Without, it holds for 2.5 s and ends.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [outDir, mbText, mode, childMb] = process.argv.slice(2);
const hold = Buffer.alloc(Number(mbText) * 1024 * 1024, 1);
const report = () => {
  const kb = Number(execFileSync("ps", ["-o", "rss=", "-p", String(process.pid)], { encoding: "utf8" }).trim());
  fs.writeFileSync(path.join(outDir, `${process.pid}.rss`), String(kb * 1024));
};

if (mode === "child") {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), outDir, childMb], { stdio: "ignore" });
  // Written once the grandchild has its memory too, a moment before both hold at once.
  setTimeout(report, 300);
  child.on("exit", () => process.exit(hold[0] === 1 ? 0 : 1));
} else {
  setTimeout(report, 100);
  setTimeout(() => process.exit(hold[0] === 1 ? 0 : 1), 2500);
}
