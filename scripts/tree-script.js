(() => {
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
  return JSON.stringify(canonical(document.documentElement));
})()
