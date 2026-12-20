#!/usr/bin/env node
/**
 * Bundles ../server.js (plus /src/* ESM modules and Express) into a single
 * self-contained CommonJS file (desktop/build/server.cjs) for Electron.
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "..");
const rootDir = path.resolve(desktopDir, "..");
const entryFile = path.join(rootDir, "server.js");
const outFile = path.join(desktopDir, "build", "server.cjs");

function loadEsbuild() {
  const candidates = [
    path.join(desktopDir, "package.json"),
    path.join(rootDir, "package.json"),
  ];
  for (const pkgJson of candidates) {
    try {
      const req = createRequire(pkgJson);
      return req("esbuild");
    } catch {}
  }
  throw new Error("Could not resolve esbuild from desktop/node_modules or root node_modules");
}

async function main() {
  const esbuild = loadEsbuild();
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  const result = await esbuild.build({
    entryPoints: [entryFile],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    outfile: outFile,
    sourcemap: false,
    logLevel: "warning",
    metafile: true,
    banner: {
      js: [
        '"use strict";',
        'const __muchiImportMetaUrl = typeof __filename === "string" && __filename ? require("node:url").pathToFileURL(__filename).href : "file:///server.cjs";',
      ].join("\n"),
    },
    define: {
      "import.meta.url": "__muchiImportMetaUrl",
    },
  });

  if (result.errors && result.errors.length > 0) {
    process.exit(1);
  }

  const stat = fs.statSync(outFile);
  console.log(`Bundled ${path.relative(rootDir, outFile)} (${(stat.size / 1024).toFixed(1)} KB)`);
}

main().catch((err) => {
  console.error("Failed to bundle desktop server:", err);
  process.exit(1);
});
