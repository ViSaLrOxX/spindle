// Records what linkedom makes of every corpus page, so a replacement parser can
// be diffed against it page by page before it is trusted with real work.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseHTML } from "../lab-native/js/node_modules/linkedom/worker.js";

const dir = new URL("../lab-native/pages/", import.meta.url);
const canonical = (node, out = []) => {
  for (const child of node.childNodes) {
    if (child.nodeType === 1) {
      const attrs = Array.from(child.attributes, (a) => `${a.name}=${JSON.stringify(a.value)}`).sort();
      out.push(`<${child.localName}${attrs.length ? " " + attrs.join(" ") : ""}>`);
      canonical(child, out);
      out.push(`</${child.localName}>`);
    } else if (child.nodeType === 3) {
      const text = child.data;
      if (text.trim()) out.push(`#${JSON.stringify(text)}`);
    } else if (child.nodeType === 8) {
      out.push(`!${JSON.stringify(child.data)}`);
    }
  }
  return out;
};

const report = { pages: 0, parser: "linkedom/worker" };
const trees = {};
for (const name of readdirSync(dir).filter((n) => n.endsWith(".html")).sort()) {
  const html = readFileSync(new URL(name, dir), "utf8");
  const { document } = parseHTML(html);
  const parts = canonical(document.documentElement);
  const text = parts.join("\n");
  trees[name.replace(/\.html$/, "")] = {
    sha256: createHash("sha256").update(text).digest("hex"),
    nodes: parts.length,
  };
  report.pages += 1;
}
writeFileSync(new URL("../measurements/parse-baseline.json", import.meta.url), JSON.stringify({ ...report, trees }, null, 2) + "\n");
console.log(`${report.pages} pages recorded`);
