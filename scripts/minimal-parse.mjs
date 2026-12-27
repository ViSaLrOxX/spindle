// A first-cut HTML parser, written to be measured against linkedom rather than
// trusted: scripts/parse-diff.mjs reports how many corpus pages it reproduces.
const voidElements = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const rawText = new Set(["script", "style", "textarea", "title"]);
const closesParagraph = new Set(["address", "article", "aside", "blockquote", "details", "div", "dl", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "hr", "main", "menu", "nav", "ol", "p", "pre", "section", "table", "ul"]);
const implied = {
  li: new Set(["li"]),
  dt: new Set(["dt", "dd"]),
  dd: new Set(["dt", "dd"]),
  p: new Set(["p"]),
  option: new Set(["option"]),
  optgroup: new Set(["optgroup", "option"]),
  td: new Set(["td", "th"]),
  th: new Set(["td", "th"]),
  tr: new Set(["tr"]),
  thead: new Set(["tbody", "tfoot", "tr", "td", "th"]),
  tbody: new Set(["tbody", "tfoot", "tr", "td", "th"]),
};
const entities = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", copy: "\u00a9", reg: "\u00ae", trade: "\u2122",
  hellip: "\u2026", mdash: "\u2014", ndash: "\u2013", lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d",
  sbquo: "\u201a", bdquo: "\u201e", laquo: "\u00ab", raquo: "\u00bb", lsaquo: "\u2039", rsaquo: "\u203a",
  bull: "\u2022", dagger: "\u2020", Dagger: "\u2021", permil: "\u2030", prime: "\u2032", Prime: "\u2033",
  minus: "\u2212", times: "\u00d7", divide: "\u00f7", plusmn: "\u00b1", deg: "\u00b0", micro: "\u00b5",
  frac12: "\u00bd", frac14: "\u00bc", frac34: "\u00be", sup1: "\u00b9", sup2: "\u00b2", sup3: "\u00b3",
  para: "\u00b6", sect: "\u00a7", middot: "\u00b7", cedil: "\u00b8", ordm: "\u00ba", ordf: "\u00aa",
  iexcl: "\u00a1", iquest: "\u00bf", cent: "\u00a2", pound: "\u00a3", curren: "\u00a4", yen: "\u00a5",
  euro: "\u20ac", dollar: "\u0024", euro: "\u20ac", fnof: "\u0192", circ: "\u02c6", tilde: "\u02dc",
  ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009", zwnj: "\u200c", zwj: "\u200d", lrm: "\u200e", rlm: "\u200f",
  shy: "\u00ad", macr: "\u00af", acute: "\u00b4", uml: "\u00a8", brvbar: "\u00a6", not: "\u00ac",
  alpha: "\u03b1", beta: "\u03b2", gamma: "\u03b3", delta: "\u03b4", epsilon: "\u03b5", lambda: "\u03bb",
  mu: "\u03bc", pi: "\u03c0", rho: "\u03c1", sigma: "\u03c3", tau: "\u03c4", phi: "\u03c6", omega: "\u03c9",
  Alpha: "\u0391", Beta: "\u0392", Gamma: "\u0393", Delta: "\u0394", Omega: "\u03a9", Sigma: "\u03a3",
  infin: "\u221e", ne: "\u2260", le: "\u2264", ge: "\u2265", asymp: "\u2248", equiv: "\u2261",
  sum: "\u2211", prod: "\u220f", radic: "\u221a", int: "\u222b", part: "\u2202", nabla: "\u2207",
  isin: "\u2208", notin: "\u2209", cap: "\u2229", cup: "\u222a", sub: "\u2282", sup: "\u2283",
  and: "\u2227", or: "\u2228", forall: "\u2200", exist: "\u2203", empty: "\u2205", isin: "\u2208",
  spades: "\u2660", clubs: "\u2663", hearts: "\u2665", diams: "\u2666", loz: "\u25ca", star: "\u2606",
  check: "\u2713", cross: "\u2717", larr: "\u2190", uarr: "\u2191", rarr: "\u2192", darr: "\u2193",
  harr: "\u2194", lArr: "\u21d0", rArr: "\u21d2", hArr: "\u21d4", rarrb: "\u21e5",
  auml: "\u00e4", ouml: "\u00f6", uuml: "\u00fc", Auml: "\u00c4", Ouml: "\u00d6", Uuml: "\u00dc",
  szlig: "\u00df", agrave: "\u00e0", aacute: "\u00e1", acirc: "\u00e2", atilde: "\u00e3", aring: "\u00e5",
  aelig: "\u00e6", ccedil: "\u00e7", egrave: "\u00e8", eacute: "\u00e9", ecirc: "\u00ea", euml: "\u00eb",
  igrave: "\u00ec", iacute: "\u00ed", icirc: "\u00ee", iuml: "\u00ef", ntilde: "\u00f1",
  ograve: "\u00f2", oacute: "\u00f3", ocirc: "\u00f4", otilde: "\u00f5", oslash: "\u00f8",
  ugrave: "\u00f9", uacute: "\u00fa", ucirc: "\u00fb", yacute: "\u00fd", yuml: "\u00ff",
  Agrave: "\u00c0", Aacute: "\u00c1", Acirc: "\u00c2", Atilde: "\u00c3", Aring: "\u00c5", AElig: "\u00c6",
  Ccedil: "\u00c7", Egrave: "\u00c8", Eacute: "\u00c9", Ecirc: "\u00ca", Euml: "\u00cb",
  Igrave: "\u00cc", Iacute: "\u00cd", Icirc: "\u00ce", Iuml: "\u00cf", Ntilde: "\u00d1",
  Ograve: "\u00d2", Oacute: "\u00d3", Ocirc: "\u00d4", Otilde: "\u00d5", Oslash: "\u00d8",
  Ugrave: "\u00d9", Uacute: "\u00da", Ucirc: "\u00db", Yacute: "\u00dd",
};

const decode = (text) => text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body) => {
  if (body[0] === "#") {
    const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
  }
  return entities[body] ?? whole;
});

const element = (name, attributes = []) => ({ type: 1, name, attributes, children: [] });
const text = (data) => ({ type: 3, data });
const comment = (data) => ({ type: 8, data });

export function parse(html) {
  const document = element("#document");
  const stack = [document];
  const top = () => stack[stack.length - 1];
  let at = 0;
  let foreign = 0;
  const push = (node) => { top().children.push(node); return node; };
  const pushText = (raw) => {
    if (!raw) return;
    push(text(decode(raw)));
  };  const open = (node) => { push(node); stack.push(node); };
  const closeThrough = (name) => {
    for (let i = stack.length - 1; i > 0; i -= 1) {
      if (stack[i].name === name) { stack.length = i; return true; }
    }
    return false;
  };
  while (at < html.length) {
    const lt = html.indexOf("<", at);
    if (lt < 0) { if (at < html.length) pushText(html.slice(at)); break; }
    if (lt > at) pushText(html.slice(at, lt));
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      push(comment(html.slice(lt + 4, end < 0 ? html.length : end)));
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith("<!doctype", lt) || html.startsWith("<!DOCTYPE", lt)) {
      const end = html.indexOf(">", lt);
      at = end < 0 ? html.length : end + 1;
      continue;
    }
    const end = html.indexOf(">", lt);
    if (end < 0) { pushText(html.slice(lt)); break; }
    const raw = html.slice(lt + 1, end);
    at = end + 1;
    if (raw.startsWith("/")) {
      const closing = raw.slice(1).trim();
      const name = foreign > 0 ? closing : closing.toLowerCase();
      if (name.toLowerCase() === "svg" || name.toLowerCase() === "math") foreign = Math.max(0, foreign - 1);
      closeThrough(name);
      continue;
    }
    const match = /^([a-zA-Z][^\s/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)\/?$/.exec(raw);
    if (!match) { pushText("<" + raw + ">"); continue; }
    const name = foreign > 0 ? match[1] : match[1].toLowerCase();
    if (name.toLowerCase() === "svg" || name.toLowerCase() === "math") foreign += 1;
    const attributes = [];
    const attrPattern = /([^\s=/>]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/g;
    let attribute;
    while ((attribute = attrPattern.exec(match[2])) !== null) {
      const value = attribute[2] === undefined ? "" : attribute[2].replace(/^["']|["']$/g, "");
      attributes.push({ name: foreign > 0 ? attribute[1] : attribute[1].toLowerCase(), value: decode(value) });
    }
    if (closesParagraph.has(name)) {
      while (stack.length > 1 && top().name === "p") stack.pop();
    }
    if (name === "tr" && top().name === "table") open(element("tbody"));
    const closes = implied[name];
    if (closes) {
      while (stack.length > 1 && closes.has(top().name)) stack.pop();
    }
    const node = element(name, attributes);
    open(node);
    if (voidElements.has(name)) { stack.pop(); continue; }
    if (rawText.has(name)) {
      const closing = html.toLowerCase().indexOf("</" + name, at);
      const stop = closing < 0 ? html.length : closing;
      const body = html.slice(at, stop);
      if (body) node.children.push(text(name === "script" || name === "style" ? body : decode(body)));
      const gt = html.indexOf(">", stop);
      at = gt < 0 ? html.length : gt + 1;
      stack.pop();
    }
  }
  const canonical = (node, out = []) => {
    for (const child of node.children) {
      if (child.type === 1) {
        const attrs = child.attributes.map((a) => `${a.name}=${JSON.stringify(a.value)}`).sort();
        out.push(`<${child.name}${attrs.length ? " " + attrs.join(" ") : ""}>`);
        canonical(child, out);
        out.push(`</${child.name}>`);
      } else if (child.type === 3) {
        if (child.data.trim()) out.push(`#${JSON.stringify(child.data)}`);
      } else if (child.type === 8) {
        out.push(`!${JSON.stringify(child.data)}`);
      }
    }
    return out;
  };
  const root = document.children.find((child) => child.type === 1 && child.name === "html");
  return root ? canonical(root) : canonical(document);
}
