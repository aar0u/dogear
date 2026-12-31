#!/usr/bin/env node
// Fill public/vendor/ (gitignored) with the zip library the upload screen uses,
// from the pinned npm package. Runs before every `wrangler dev` and `wrangler
// deploy`, so the served file always matches package.json.

import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const outDir = join(root, "public", "vendor");

rmSync(outDir, { recursive: true, force: true }); // no leftovers from older pins
mkdirSync(outDir, { recursive: true });
copyFileSync(join(root, "node_modules", "fflate", "esm", "browser.js"), join(outDir, "fflate.js"));
