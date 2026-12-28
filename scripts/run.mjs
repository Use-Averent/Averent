import { spawnSync } from "node:child_process";
/** Runs wrangler on Windows, macOS and Linux. */
export function wrangler(args, { quiet = false, allowFail = false } = {}) {
  const r = spawnSync("npx", ["wrangler", ...args], { shell: process.platform === "win32", encoding: "utf8", stdio: quiet ? ["inherit", "pipe", "pipe"] : "inherit" });
  if (r.status !== 0 && !allowFail) {
    if (quiet) console.error(r.stdout, r.stderr);
    console.error(`\nStopped: wrangler ${args.join(" ")} did not finish.`);
    process.exit(1);
  }
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, stdout: r.stdout ?? "" };
}
