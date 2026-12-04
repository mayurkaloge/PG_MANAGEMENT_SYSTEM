#!/usr/bin/env node
/* Regenerates the marked regions of sw.js (OD-2 Deliverable B, Decision D5):
   the precache list is derived from the files the app actually loads
   (index.html's local scripts/styles, the manifest and its icons), and the
   cache name carries the commit stamp so a new deploy never serves a stale
   mixed shell. Run `node dev/update-precache.js` after changing the file set;
   test/precache.test.mjs fails when the list has rotted. */
"use strict";
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");

function commitStamp() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"] })
      .toString().trim();
  } catch (_) {
    return "dev-" + Date.now().toString(36); // no git (zip download) — still version-stamped
  }
}

/* Every local file reference in index.html: script srcs, stylesheets, the
   manifest link, and touch icons. Remote URLs (none in the app today) and
   protocol-relative refs are skipped — only same-origin shell is precached. */
function shellFilesFromIndexHtml() {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const refs = [];
  for (const m of html.matchAll(/<script\s+src="([^"]+)"/g)) refs.push(m[1]);
  for (const m of html.matchAll(/<link[^>]+href="([^"]+)"/g)) refs.push(m[1]);
  return refs.filter((r) => !/^[a-z]+:|^\/\//i.test(r));
}

/* The manifest's own icons complete the installable shell. */
function iconFilesFromManifest() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  return (manifest.icons || []).map((i) => i.src).filter(Boolean);
}

/* OD-3 D2: the vendored vision bundle and every model asset under
   vendor/vision/ (weights, manifests, any runtime-fetched .wasm) walk in
   here. They are precached same-origin so offline attendance works after
   first load — a CDN-hosted model would break it. */
function visionFiles() {
  const dir = path.join(ROOT, "vendor", "vision");
  if (!fs.existsSync(dir)) return [];
  const out = [];
  (function walk(rel) {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const relPath = rel ? rel + "/" + e.name : e.name;
      if (e.isDirectory()) walk(relPath);
      else out.push("vendor/vision/" + relPath);
    }
  })("");
  return out.sort();
}

/* The vision cache name is stamped from the CONTENT of the vision assets,
   not the commit: a shell-only deploy keeps the multi-MB weights cached and
   re-downloads nothing; a weight change rolls the cache cleanly. */
function visionStamp() {
  if (!visionFiles().length) return "none";
  const crypto = require("crypto");
  const sha = crypto.createHash("sha1");
  visionFiles().forEach((f) => {
    sha.update(f);
    sha.update(String(fs.statSync(path.join(ROOT, f)).size));
  });
  return sha.digest("hex").slice(0, 8);
}

function expectedFiles() {
  const set = new Set(["./"]); // the navigation fallback
  shellFilesFromIndexHtml().forEach((f) => set.add(f));
  iconFilesFromManifest().forEach((f) => set.add(f));
  set.add("index.html");
  return [...set].sort();
}

function main() {
  const swPath = path.join(ROOT, "sw.js");
  const src = fs.readFileSync(swPath, "utf8");
  const stamp = commitStamp();
  const vStamp = visionStamp();
  const list = expectedFiles()
    .map((f) => "  " + JSON.stringify(f) + ",")
    .join("\n");
  const vList = visionFiles()
    .map((f) => "  " + JSON.stringify(f) + ",")
    .join("\n");
  const next = src
    .replace(/const CACHE = "pgmanager-shell-[^"]*";/, 'const CACHE = "pgmanager-shell-' + stamp + '";')
    .replace(/const VISION_CACHE = "pgmanager-vision-[^"]*";/, 'const VISION_CACHE = "pgmanager-vision-' + vStamp + '";')
    .replace(
      /(\/\*<<PRECACHE>>\*\/)[\s\S]*(\/\*<<\/PRECACHE>>\*\/)/,
      "$1\n" + list + "\n" + "$2"
    )
    .replace(
      /(\/\*<<VISION>>\*\/)[\s\S]*(\/\*<<\/VISION>>\*\/)/,
      "$1\n" + vList + "\n" + "$2"
    );
  fs.writeFileSync(swPath, next);
  console.log("sw.js precache regenerated (" + expectedFiles().length + " shell files, " +
    visionFiles().length + " vision assets, cache stamps " + stamp + " / vision " + vStamp + ")");
}

main();
