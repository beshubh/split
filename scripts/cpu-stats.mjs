// Reads `wrangler tail --format json` output and prints CPU time percentiles for /api/sync.
import { readFileSync } from "node:fs";
const text = readFileSync(process.argv[2], "utf8");
const events = [];
let depth = 0, start = -1, inStr = false, esc = false;
for (let i = 0; i < text.length; i++) {
  const ch = text[i];
  if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
  if (ch === '"') inStr = true;
  else if (ch === "{") { if (depth++ === 0) start = i; }
  else if (ch === "}" && --depth === 0) { try { events.push(JSON.parse(text.slice(start, i + 1))); } catch {} }
}
const cpu = events
  .filter((e) => String(e?.event?.request?.url ?? "").includes("/api/sync"))
  .map((e) => e.cpuTime)
  .filter((x) => typeof x === "number")
  .sort((a, b) => a - b);
if (!cpu.length) { console.log("no events; first keys:", events[0] && Object.keys(events[0])); process.exit(1); }
const p = (q) => cpu[Math.min(cpu.length - 1, Math.ceil(q * cpu.length) - 1)];
if (process.env.ALL) console.log(cpu.join(" "));
console.log(JSON.stringify({ n: cpu.length, min: cpu[0], p50: p(0.5), p95: p(0.95), p99: p(0.99), max: cpu.at(-1) }));
