// Fails if the built app is over its size budgets. Run after `vite build`.
//   JS ≤ 60 KB gzipped (everything the client can load), CSS ≤ 10 KB gzipped, fonts ≤ 40 KB.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const ROOT = "dist/client";
const BUDGET = { js: 60 * 1024, css: 10 * 1024, font: 40 * 1024 };

function walk(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const gz = (p) => gzipSync(readFileSync(p), { level: 9 }).length;
const files = walk(ROOT);
// The service worker and its workbox runtime run in the worker, not the page; reported separately.
const swFiles = files.filter((f) => /\/(sw|workbox-[\w-]+)\.js$/.test(f));
const js = files.filter((f) => f.endsWith(".js") && !swFiles.includes(f));
const css = files.filter((f) => f.endsWith(".css"));
const fonts = files.filter((f) => f.endsWith(".woff2"));

const sum = (list, size) => list.reduce((n, f) => n + size(f), 0);
const rows = [
  ["js (gzip)", sum(js, gz), BUDGET.js],
  ["css (gzip)", sum(css, gz), BUDGET.css],
  ["fonts", sum(fonts, (f) => statSync(f).size), BUDGET.font],
];
const kb = (n) => `${(n / 1024).toFixed(2)} KB`;
let ok = true;
for (const [name, size, budget] of rows) {
  const pass = size <= budget;
  ok &&= pass;
  console.log(`${pass ? "ok  " : "OVER"} ${name.padEnd(11)} ${kb(size).padStart(10)} / ${kb(budget)}`);
}
for (const f of js) console.log(`     ${f.replace(`${ROOT}/`, "").padEnd(44)} ${kb(gz(f)).padStart(10)}`);
console.log(`     (service worker: ${kb(sum(swFiles, gz))} gzip, not counted)`);
if (!ok) process.exit(1);
