// Compares the first-cut parser with linkedom on real pages, where the markup
// is not tidy. Corpus fixtures are well formed; this is the honest test.
import { parseHTML } from "../lab-native/js/node_modules/linkedom/worker.js";
import { parse } from "./minimal-parse.mjs";

const canonical = (node, out = []) => {
  for (const child of node.childNodes) {
    if (child.nodeType === 1) {
      const attrs = Array.from(child.attributes, (a) => `${a.name}=${JSON.stringify(a.value)}`).sort();
      out.push(`<${child.localName}${attrs.length ? " " + attrs.join(" ") : ""}>`);
      canonical(child, out);
      out.push(`</${child.localName}>`);
    } else if (child.nodeType === 3) {
      if (child.data.trim()) out.push(`#${JSON.stringify(child.data)}`);
    } else if (child.nodeType === 8) {
      out.push(`!${JSON.stringify(child.data)}`);
    }
  }
  return out;
};

const urls = process.argv.slice(2);
for (const url of urls) {
  let html;
  try {
    const response = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (compatible; spindle-parse-check)" } });
    html = await response.text();
  } catch (error) {
    console.log(`${url}\tfetch failed: ${error.message}`);
    continue;
  }
  const reference = canonical(parseHTML(html).document.documentElement);
  const ours = parse(html);
  let same = reference.length === ours.length;
  let first = -1;
  for (let i = 0; i < Math.min(reference.length, ours.length); i += 1) {
    if (reference[i] !== ours[i]) { same = false; first = i; break; }
  }
  if (same) console.log(`${url}\tmatch\t${reference.length} nodes\t${html.length} bytes`);
  else console.log(`${url}\tDIFF at ${first}\t${reference.length} vs ${ours.length} nodes\t${JSON.stringify(reference[first]).slice(0, 90)} <> ${JSON.stringify(ours[first]).slice(0, 90)}`);
}
