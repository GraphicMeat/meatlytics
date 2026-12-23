#!/usr/bin/env node
/*
 * Builds src/tracker/gm.js -> dist/gm.js.
 * Minify strategy: strip comments, trim indentation, drop blank lines.
 * No tokenizer / renaming -- safe by construction, and gzip eats the rest
 * (repeated whitespace/indentation compresses to ~nothing anyway).
 * The connected tracker and dashboard use esbuild at build time only.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const SRC = path.join(__dirname, "..", "src", "tracker", "gm.js");
const OUT = path.join(__dirname, "..", "dist", "gm.js");
const PAYMENTS_OUT = path.join(path.dirname(OUT), "gm-payments.js");
const LIMIT = 3072;

const DASH_SRC = path.join(__dirname, "..", "src", "dashboard", "index.html");
const DASH_OUT = path.join(__dirname, "..", "dist", "dashboard.html");
const DASH_LIMIT = 72 * 1024;

function minify(src) {
  // Strip /* ... */ block comments. Source is written so no comment marker
  // ever appears inside a string or regex literal.
  src = src.replace(/\/\*[\s\S]*?\*\//g, "");
  return src
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length && !l.startsWith("//"))
    .join("\n");
}

function build() {
  const src = fs.readFileSync(SRC, "utf8");
  const min = minify(src);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, min);
  // Both variants are served at /gm.js. Never put visitor-specific data in
  // the cacheable script, or rely on an extra module loading before checkout.
  const handler = fs.readFileSync(path.join(path.dirname(SRC), "payments.js"), "utf8");
  if (!src.includes("var linkPayments;")) throw new Error("Missing checkout handler slot");
  const { code } = require("esbuild").transformSync(src.replace("var linkPayments;", () => handler),
    { minify: true, target: "es2020" });
  if (/https?:\/\//.test(min + code)) throw new Error("Tracker includes a third-party URL");
  fs.writeFileSync(PAYMENTS_OUT, code);
  const size = zlib.gzipSync(code, { level: 9 }).length;
  console.log(`gm.js with payments: ${size} bytes gzipped (limit ${LIMIT})`);
  if (size > LIMIT) throw new Error("Payments tracker exceeds gzip budget");
  const gz = zlib.gzipSync(min, { level: 9 });
  console.log(
    `gm.js: ${src.length} -> ${min.length} bytes minified, ${gz.length} bytes gzipped (limit ${LIMIT})`
  );
  if (gz.length > LIMIT) {
    console.error(
      `FAIL: gm.js gzipped size ${gz.length} exceeds ${LIMIT} byte budget`
    );
    process.exitCode = 1;
  }
  return { min, gzipSize: gz.length, connected: code };
}

// Dashboard is authored as one self-contained HTML file (inline CSS/JS, no CDN).
// Keep server-substituted bootstrap values outside the minified script.
// esbuild is only required by the development build, never by the middleware.
function buildDashboard() {
  const src = fs.readFileSync(DASH_SRC, "utf8");
  const marker = "// Dashboard application";
  const start = src.indexOf(marker);
  const end = src.lastIndexOf("</script>");
  if (start < 0 || end < start) throw new Error("Missing dashboard script boundary");
  const { code } = require("esbuild").transformSync(src.slice(start, end), {
    minify: true, format: "iife", target: "es2020", charset: "utf8"
  });
  const html = src.slice(0, start) + code + src.slice(end);
  fs.mkdirSync(path.dirname(DASH_OUT), { recursive: true });
  fs.writeFileSync(DASH_OUT, html);
  const bytes = Buffer.byteLength(html, "utf8");
  const gz = zlib.gzipSync(html, { level: 9 }).length;
  console.log(
    `dashboard.html: ${bytes} bytes raw, ${gz} bytes gzipped (limit ${DASH_LIMIT})`
  );
  // XML namespace URIs (createElementNS) are identifiers, not network fetches.
  if (/https?:\/\/(?!www\.w3\.org\/)/.test(html)) {
    console.error("FAIL: dashboard references an external http(s) host");
    process.exitCode = 1;
  }
  if (bytes > DASH_LIMIT) {
    console.error(`FAIL: dashboard.html ${bytes} exceeds ${DASH_LIMIT} byte budget`);
    process.exitCode = 1;
  }
  return { bytes, gzipSize: gz };
}

if (require.main === module) {
  build();
  buildDashboard();
}

module.exports = { minify, build, buildDashboard, SRC, OUT, LIMIT, DASH_OUT, DASH_LIMIT, PAYMENTS_OUT };
