// Compares the first-cut parser with Chromium's own DOM, which is the judge
// the lane is measured against. Only meaningful on pages that do not rewrite
// the DOM after load, so pass static pages.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parse } from "./minimal-parse.mjs";

const script = readFileSync(new URL("./tree-script.js", import.meta.url), "utf8");
const urls = process.argv.slice(2);
for (const url of urls) {
  let reference;
  try {
    const raw = execFileSync("/tmp/spindle-local-bench/blood", ["eval", "--script", script, url], { encoding: "utf8", timeout: 60000 });
    reference = JSON.parse(JSON.parse(raw));
  } catch (error) {
    console.log(`${url}\tchromium failed: ${String(error.message).slice(0, 80)}`);
    continue;
  }
  const html = url.startsWith("file://")
    ? readFileSync(new URL(url), "utf8")
    : await (await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (compatible; spindle-parse-check)" } })).text();
  const ours = parse(html);
  let first = -1;
  for (let i = 0; i < Math.min(reference.length, ours.length); i += 1) {
    if (reference[i] !== ours[i]) { first = i; break; }
  }
  if (first < 0 && reference.length === ours.length) console.log(`${url}\tmatch\t${reference.length} nodes`);
  else console.log(`${url}\tDIFF at ${first}\t${reference.length} vs ${ours.length}\t${JSON.stringify(reference[first]).slice(0, 80)} <> ${JSON.stringify(ours[first]).slice(0, 80)}`);
}
