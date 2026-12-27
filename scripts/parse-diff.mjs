// Diffs the first-cut parser against the recorded linkedom baseline.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { parse } from "./minimal-parse.mjs";

const dir = new URL("../lab-native/pages/", import.meta.url);
const baseline = JSON.parse(readFileSync(new URL("../measurements/parse-baseline.json", import.meta.url), "utf8")).trees;
let same = 0;
const mismatched = [];
for (const name of readdirSync(dir).filter((n) => n.endsWith(".html")).sort()) {
  const key = name.replace(/\.html$/, "");
  const html = readFileSync(new URL(name, dir), "utf8");
  const text = parse(html).join("\n");
  const sha256 = createHash("sha256").update(text).digest("hex");
  if (baseline[key] && baseline[key].sha256 === sha256) same += 1;
  else mismatched.push(key);
}
const report = { pages: Object.keys(baseline).length, matching: same, mismatched: mismatched.slice(0, 40), mismatched_total: mismatched.length };
writeFileSync(new URL("../measurements/parse-diff.json", import.meta.url), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ pages: report.pages, matching: same, mismatched_total: report.mismatched_total }));
console.log("first mismatches:", mismatched.slice(0, 12).join(", "));
