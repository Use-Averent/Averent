// First-time setup: signs in to Cloudflare, makes the database and puts the site online.
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { wrangler } from "./run.mjs";

const CONFIG = new URL("../wrangler.jsonc", import.meta.url), NAME = "averent-base-db";
const step = (t) => console.log(`\n== ${t}`);

step("1/4 Cloudflare account");
const who = wrangler(["whoami"], { quiet: true, allowFail: true });
if (/not authenticated|not logged in/i.test(who.out) || !who.ok) wrangler(["login"]);
else console.log("Already signed in.");

step("2/4 Database");
const find = () => {
  const { stdout } = wrangler(["d1", "list", "--json"], { quiet: true });
  const list = JSON.parse(stdout.slice(stdout.indexOf("[")));
  return list.find((d) => d.name === NAME)?.uuid;
};
let id = find();
if (!id) { wrangler(["d1", "create", NAME], { quiet: true }); id = find(); }
if (!id) { console.error("The database was not found after creating it. Run this command again."); process.exit(1); }
const before = readFileSync(CONFIG, "utf8");
writeFileSync(CONFIG, before.replace(/("database_id":\s*")[^"]*"/, `$1${id}"`));
console.log(`Using database ${id}.`);

step("3/4 Tables");
wrangler(["d1", "execute", NAME, "--remote", "--file=schema.sql", "--yes"]);

step("4/4 Publish");
const build = spawnSync(process.execPath, ["site/build.mjs"], { stdio: "inherit" });
if (build.status !== 0) process.exit(1);
wrangler(["deploy"]);
console.log("\nDone. The address of your site is in the lines above and ends in workers.dev.");
