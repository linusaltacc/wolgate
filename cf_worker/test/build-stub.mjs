// Builds test/.stubbed.mjs: src/index.js with the Cloudflare-only import replaced by a stub,
// so the Worker and its Durable Object can run under plain Node (no wrangler/miniflare needed).
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, "../src/index.js"), "utf8").replace(
  'import { DurableObject } from "cloudflare:workers";',
  "class DurableObject { constructor(c, e) { this.ctx = c; this.env = e; } }").replace(
  'from "./mcp.js"', 'from "../src/mcp.js"');
if (src.includes("cloudflare:workers")) throw new Error("stub replacement failed");
fs.writeFileSync(path.join(here, ".stubbed.mjs"), src);
