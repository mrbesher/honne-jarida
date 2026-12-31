import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

const linked = "wrangler.linked.jsonc";
execFileSync("wrangler", ["deploy", ...(existsSync(linked) ? ["--config", linked] : []), ...process.argv.slice(2)], {stdio: "inherit"});
