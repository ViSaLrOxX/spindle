// The node and tree layer a smaller DOM would need, written to be measured
// against the census in measurements/api-census.json.
import { parse } from "./minimal-parse.mjs";

const ELEMENT = 1;
const TEXT = 3;
const COMMENT = 8;

class Node {
  constructor(type, owner) {
    this.nodeType = type;
    this.ownerDocument = owner;
    this.parentNode = null;
    this.childNodes = [];
  }
  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === ELEMENT ? this.parentNode : null;
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] || null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this);
    return this.parentNode.childNodes[index + 1] || null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this);
    return index > 0 ? this.parentNode.childNodes[index - 1] : null;
  }
  appendChild(node) {
    return this.insertBefore(node, null);
  }
  insertBefore(node, reference) {
    if (node.parentNode) node.parentNode.removeChild(node);
    const at = reference ? this.childNodes.indexOf(reference) : -1;
    if (at < 0) this.childNodes.push(node);
    else this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(node) {
    const at = this.childNodes.indexOf(node);
    if (at >= 0) this.childNodes.splice(at, 1);
    node.parentNode = null;
    return node;
  }
  replaceChild(node, old) {
    this.insertBefore(node, old);
    return this.removeChild(old);
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  get textContent() {
    if (this.nodeType === TEXT || this.nodeType === COMMENT) return this.data;
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(value) {
    this.childNodes = [];
    if (value !== "" && value !== null && value !== undefined) {
      const node = new Text(this.ownerDocument, String(value));
      this.appendChild(node);
    }
  }
  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node.nodeType === 9;
  }
}

class Text extends Node {
  constructor(owner, data) {
    super(TEXT, owner);
    this.data = data;
  }
  get nodeValue() {
    return this.data;
  }
  set nodeValue(value) {
    this.data = String(value);
  }
  get nodeName() {
    return "#text";
  }
}

class Comment extends Text {
  constructor(owner, data) {
    super(owner, data);
    this.nodeType = COMMENT;
  }
  get nodeName() {
    return "#comment";
  }
}

class ClassList {
  constructor(element) {
    this.element = element;
  }
  get value() {
    return this.element.getAttribute("class") || "";
  }
  set value(text) {
    this.element.setAttribute("class", text);
  }
  get length() {
    return this.tokens().length;
  }
  tokens() {
    return this.value.split(/\s+/).filter(Boolean);
  }
  contains(name) {
    return this.tokens().includes(name);
  }
  add(...names) {
    const held = new Set(this.tokens());
    for (const name of names) held.add(name);
    this.value = Array.from(held).join(" ");
  }
  remove(...names) {
    const drop = new Set(names);
    this.value = this.tokens().filter((name) => !drop.has(name)).join(" ");
  }
  toggle(name, force) {
    const has = this.contains(name);
    const next = force === undefined ? !has : Boolean(force);
    if (next) this.add(name);
    else this.remove(name);
    return next;
  }
  replace(from, to) {
    if (!this.contains(from)) return false;
    const held = this.tokens().map((name) => (name === from ? to : name));
    this.value = held.join(" ");
    return true;
  }
  item(index) {
    return this.tokens()[index] ?? null;
  }
  toString() {
    return this.value;
  }
}

class Element extends Node {
  constructor(owner, name) {
    super(ELEMENT, owner);
    this.localName = name;
    this.attributes = new Map();
  }
  get tagName() {
    return this.localName.toUpperCase();
  }
  get nodeName() {
    return this.tagName;
  }
  get id() {
    return this.getAttribute("id") || "";
  }
  set id(value) {
    this.setAttribute("id", value);
  }
  get className() {
    return this.getAttribute("class") || "";
  }
  set className(value) {
    this.setAttribute("class", value);
  }
  getAttribute(name) {
    const held = this.attributes.get(String(name).toLowerCase());
    return held === undefined ? null : held;
  }
  setAttribute(name, value) {
    this.attributes.set(String(name).toLowerCase(), String(value));
  }
  hasAttribute(name) {
    return this.attributes.has(String(name).toLowerCase());
  }
  removeAttribute(name) {
    this.attributes.delete(String(name).toLowerCase());
  }
  toggleAttribute(name, force) {
    const has = this.hasAttribute(name);
    const next = force === undefined ? !has : Boolean(force);
    if (next) this.setAttribute(name, "");
    else this.removeAttribute(name);
    return next;
  }
  get classList() {
    return (this.classListValue ??= new ClassList(this));
  }
  get dataset() {
    const element = this;
    return new Proxy({}, {
      get(_target, key) {
        return element.getAttribute("data-" + String(key).replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())) ?? undefined;
      },
      set(_target, key, value) {
        element.setAttribute("data-" + String(key).replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()), value);
        return true;
      },
      has(_target, key) {
        return element.hasAttribute("data-" + String(key).replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()));
      },
      ownKeys() {
        return Array.from(element.attributes.keys())
          .filter((name) => name.startsWith("data-"))
          .map((name) => name.slice(5).replace(/-([a-z])/g, (_whole, c) => c.toUpperCase()));
      },
      getOwnPropertyDescriptor() {
        return { enumerable: true, configurable: true };
      },
    });
  }
  get children() {
    return this.childNodes.filter((child) => child.nodeType === ELEMENT);
  }
  get childElementCount() {
    return this.children.length;
  }
  get firstElementChild() {
    return this.children[0] || null;
  }
  get lastElementChild() {
    const held = this.children;
    return held[held.length - 1] || null;
  }
  get nextElementSibling() {
    const siblings = this.parentNode ? this.parentNode.children : [];
    return siblings[siblings.indexOf(this) + 1] || null;
  }
  get previousElementSibling() {
    const siblings = this.parentNode ? this.parentNode.children : [];
    return siblings[siblings.indexOf(this) - 1] || null;
  }
  querySelectorAll(selector) {
    const groups = String(selector).split(",").map((part) => part.trim()).filter(Boolean);
    const found = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType !== ELEMENT) continue;
        if (groups.some((group) => matchesSelector(child, group))) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  matches(selector) {
    return matchesSelector(this, String(selector).trim());
  }
  closest(selector) {
    let node = this;
    while (node && node.nodeType === ELEMENT) {
      if (matchesSelector(node, String(selector).trim())) return node;
      node = node.parentNode;
    }
    return null;
  }
  getElementsByTagName(name) {
    const wanted = String(name).toLowerCase();
    const found = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType !== ELEMENT) continue;
        if (wanted === "*" || child.localName === wanted) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  getElementsByClassName(name) {
    const wanted = String(name).split(/\s+/).filter(Boolean);
    return this.querySelectorAll(wanted.map((one) => "." + one).join("")).filter((element) => wanted.every((one) => element.classList.contains(one)));
  }
  cloneNode(deep) {
    const copy = new Element(this.ownerDocument, this.localName);
    for (const [name, value] of this.attributes) copy.attributes.set(name, value);
    if (deep) for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
    return copy;
  }
  append(...nodes) {
    for (const node of nodes) this.appendChild(typeof node === "string" ? new Text(this.ownerDocument, node) : node);
  }
  prepend(...nodes) {
    for (const node of nodes.reverse()) this.insertBefore(typeof node === "string" ? new Text(this.ownerDocument, node) : node, this.firstChild);
  }
  replaceChildren(...nodes) {
    for (const child of this.childNodes.slice()) this.removeChild(child);
    this.append(...nodes);
  }
  after(...nodes) {
    if (!this.parentNode) return;
    for (const node of nodes) this.parentNode.insertBefore(typeof node === "string" ? new Text(this.ownerDocument, node) : node, this.nextSibling);
  }
  before(...nodes) {
    if (!this.parentNode) return;
    for (const node of nodes) this.parentNode.insertBefore(typeof node === "string" ? new Text(this.ownerDocument, node) : node, this);
  }
}

const reflect = (Element, name, property) => {
  Object.defineProperty(Element.prototype, property, {
    configurable: true,
    get() {
      return this.getAttribute(name) ?? "";
    },
    set(value) {
      this.setAttribute(name, value);
    },
  });
};

for (const [name, property] of [["title", "title"], ["href", "href"], ["src", "src"], ["alt", "alt"], ["name", "name"], ["type", "type"], ["content", "content"], ["rel", "rel"]]) {
  reflect(Element, name, property);
}

const flag = (Element, name, property) => {
  Object.defineProperty(Element.prototype, property, {
    configurable: true,
    get() {
      return this.hasAttribute(name);
    },
    set(value) {
      if (value) this.setAttribute(name, "");
      else this.removeAttribute(name);
    },
  });
};

flag(Element, "hidden", "hidden");
flag(Element, "disabled", "disabled");
flag(Element, "checked", "checked");
flag(Element, "selected", "selected");

Object.defineProperty(Element.prototype, "value", {
  configurable: true,
  get() {
    if (this.localName === "textarea") return this.textContent;
    if (this.localName === "option") return this.getAttribute("value") ?? this.textContent;
    return this.getAttribute("value") ?? "";
  },
  set(value) {
    if (this.localName === "textarea") this.textContent = String(value);
    else this.setAttribute("value", String(value));
  },
});

Object.defineProperty(Element.prototype, "defaultValue", {
  configurable: true,
  get() {
    return this.getAttribute("value") ?? (this.localName === "textarea" ? this.textContent : "");
  },
  set(value) {
    this.setAttribute("value", String(value));
  },
});

Object.defineProperty(Element.prototype, "selectedIndex", {
  configurable: true,
  get() {
    const held = this.options;
    return held.findIndex((option) => option.selected);
  },
  set(index) {
    this.options.forEach((option, at) => { option.selected = at === Number(index); });
  },
});

Object.defineProperty(Element.prototype, "options", {
  configurable: true,
  get() {
    return this.localName === "select" ? this.getElementsByTagName("option") : [];
  },
});

Object.defineProperty(Element.prototype, "selectedOptions", {
  configurable: true,
  get() {
    return this.options.filter((option) => option.selected);
  },
});

Object.defineProperty(Element.prototype, "rows", {
  configurable: true,
  get() {
    if (this.localName === "table") return this.getElementsByTagName("tr");
    if (this.localName === "thead" || this.localName === "tbody" || this.localName === "tfoot") return this.getElementsByTagName("tr");
    return [];
  },
});

Object.defineProperty(Element.prototype, "cells", {
  configurable: true,
  get() {
    return this.localName === "tr" ? this.children.filter((child) => child.localName === "td" || child.localName === "th") : [];
  },
});

const tableNumber = (Element, name, property) => {
  Object.defineProperty(Element.prototype, property, {
    configurable: true,
    get() {
      return Number(this.getAttribute(name) ?? 1);
    },
    set(value) {
      this.setAttribute(name, String(value));
    },
  });
};

tableNumber(Element, "colspan", "colSpan");
tableNumber(Element, "rowspan", "rowSpan");

Object.defineProperty(Element.prototype, "innerHTML", {
  configurable: true,
  get() {
    return this.childNodes.map((child) => (child.nodeType === ELEMENT ? child.outerHTML : child.data)).join("");
  },
  set(markup) {
    const document = parseDocument("<body>" + String(markup) + "</body>");
    this.replaceChildren(...(document.body ? document.body.childNodes.slice() : []));
  },
});

Object.defineProperty(Element.prototype, "outerHTML", {
  configurable: true,
  get() {
    const attributes = Array.from(this.attributes, ([name, value]) => (value === "" ? ` ${name}` : ` ${name}="${value.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`)).join("");
    const inner = this.childNodes.map((child) => (child.nodeType === ELEMENT ? child.outerHTML : child.nodeType === COMMENT ? `<!--${child.data}-->` : child.data)).join("");
    return `<${this.localName}${attributes}>${inner}</${this.localName}>`;
  },
});

Object.defineProperty(Element.prototype, "innerText", {
  configurable: true,
  get() {
    return this.textContent;
  },
  set(value) {
    this.textContent = String(value);
  },
});

for (const property of ["offsetWidth", "offsetHeight", "offsetTop", "offsetLeft", "clientWidth", "clientHeight", "clientTop", "clientLeft", "scrollWidth", "scrollHeight"]) {
  Object.defineProperty(Element.prototype, property, {
    configurable: true,
    get() {
      throw new Error(property + " needs layout this tree does not model");
    },
  });
}

for (const method of ["getBoundingClientRect", "getClientRects"]) {
  Object.defineProperty(Element.prototype, method, {
    configurable: true,
    value() {
      throw new Error(method + " needs layout this tree does not model");
    },
  });
}

const listeners = new WeakMap();

Node.prototype.addEventListener = function (type, handler) {
  const held = listeners.get(this) || new Map();
  const list = held.get(type) || [];
  if (!list.includes(handler)) list.push(handler);
  held.set(type, list);
  listeners.set(this, held);
};

Node.prototype.removeEventListener = function (type, handler) {
  const held = listeners.get(this);
  if (!held) return;
  held.set(type, (held.get(type) || []).filter((one) => one !== handler));
};

Node.prototype.dispatchEvent = function (event) {
  const path = [];
  for (let node = this; node; node = node.parentNode) path.push(node);
  let stopped = false;
  event.target = event.target || this;
  event.currentTarget = this;
  const fire = (node) => {
    const held = listeners.get(node);
    const list = (held && held.get(event.type)) || [];
    for (const handler of list.slice()) {
      event.currentTarget = node;
      if (typeof handler === "function") handler.call(node, event);
      else if (handler && typeof handler.handleEvent === "function") handler.handleEvent(event);
      if (event.propagationStopped) { stopped = true; return; }
    }
  };
  if (!event.bubbles) { fire(this); return !event.defaultPrevented; }
  for (const node of path) {
    fire(node);
    if (stopped) break;
  }
  return !event.defaultPrevented;
};

for (const method of ["click", "focus", "blur", "submit", "reset"]) {
  Object.defineProperty(Element.prototype, method, {
    configurable: true,
    value() {
      this.dispatchEvent(makeEvent(method, { bubbles: method === "click" || method === "submit", cancelable: true }));
    },
  });
}

const makeEvent = (type, options = {}) => ({
  type,
  bubbles: Boolean(options.bubbles),
  cancelable: Boolean(options.cancelable),
  defaultPrevented: false,
  propagationStopped: false,
  target: null,
  currentTarget: null,
  preventDefault() { this.defaultPrevented = true; },
  stopPropagation() { this.propagationStopped = true; },
  stopImmediatePropagation() { this.propagationStopped = true; },
});

const matchesSelector = (element, selector) => {
  const parts = selector.trim().split(/\s+/);
  const last = parts[parts.length - 1];
  if (!matchesSimple(element, last)) return false;
  let node = element.parentNode;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    let found = false;
    while (node && node.nodeType === ELEMENT) {
      if (matchesSimple(node, parts[i])) { found = true; node = node.parentNode; break; }
      node = node.parentNode;
    }
    if (!found) return false;
  }
  return true;
};

const matchesSimple = (element, part) => {
  const tag = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(part);
  if (tag && element.localName !== tag[0].toLowerCase()) return false;
  for (const id of part.match(/#[A-Za-z0-9_-]+/g) || []) if (element.id !== id.slice(1)) return false;
  for (const cls of part.match(/\.[A-Za-z0-9_-]+/g) || []) if (!element.classList.contains(cls.slice(1))) return false;
  for (const attr of part.match(/\[[^\]]+\]/g) || []) {
    const body = attr.slice(1, -1);
    const equals = body.indexOf("=");
    if (equals < 0) {
      if (!element.hasAttribute(body.trim())) return false;
    } else {
      const name = body.slice(0, equals).trim();
      const value = body.slice(equals + 1).trim().replace(/^["']|["']$/g, "");
      if (element.getAttribute(name) !== value) return false;
    }
  }
  return true;
};

const build = (owner, node) => {
  if (node.type === TEXT) return new Text(owner, node.data);
  if (node.type === 8) return new Comment(owner, node.data);
  const element = new Element(owner, node.name);
  for (const attribute of node.attributes) element.attributes.set(attribute.name.toLowerCase(), attribute.value);
  for (const child of node.children) element.appendChild(build(owner, child));
  return element;
};

export class Document extends Node {
  constructor() {
    super(9, null);
    this.ownerDocument = this;
  }
  createElement(name) {
    return new Element(this, String(name).toLowerCase());
  }
  createTextNode(data) {
    return new Text(this, String(data));
  }
  createComment(data) {
    return new Comment(this, String(data));
  }
  get documentElement() {
    return this.childNodes.find((node) => node.nodeType === ELEMENT) || null;
  }
  get body() {
    return this.querySelector("body");
  }
  get head() {
    return this.querySelector("head");
  }
  getElementById(id) {
    return this.querySelector("#" + id);
  }
  getElementsByTagName(name) {
    const root = this.documentElement;
    return root ? root.getElementsByTagName(name) : [];
  }
  getElementsByClassName(name) {
    const root = this.documentElement;
    return root ? root.getElementsByClassName(name) : [];
  }
  querySelector(selector) {
    const root = this.documentElement;
    if (!root) return null;
    if (matchesSelector(root, String(selector).trim())) return root;
    return root.querySelector(selector);
  }
  querySelectorAll(selector) {
    const root = this.documentElement;
    if (!root) return [];
    const found = root.querySelectorAll(selector);
    return matchesSelector(root, String(selector).trim()) ? [root, ...found] : found;
  }
}

export function parseDocument(html) {
  const document = new Document();
  const parsed = parse(html);
  const holder = { type: 1, name: "#root", attributes: [], children: [] };
  const rebuild = (out) => {
    for (const entry of parsed) {
      if (entry.startsWith("<") && !entry.startsWith("</")) {
        const match = /^<([^ >]+)((?: [^>]*)?)>$/.exec(entry);
        if (match) {
          const node = { type: 1, name: match[1], attributes: [], children: [] };
          const attrs = match[2].trim();
          if (attrs) {
            const pattern = /([^=\s]+)="((?:[^"\\]|\\.)*)"/g;
            let attribute;
            while ((attribute = pattern.exec(attrs)) !== null) {
              node.attributes.push({ name: attribute[1], value: JSON.parse('"' + attribute[2] + '"') });
            }
          }
          out.children.push(node);
          out = node;
        }
        continue;
      }
      if (entry.startsWith("</")) {
        out = out.parent ?? out;
        continue;
      }
      if (entry.startsWith("#")) {
        out.children.push({ type: 3, data: JSON.parse(entry.slice(1)) });
        continue;
      }
      if (entry.startsWith("!")) out.children.push({ type: 8, data: JSON.parse(entry.slice(1)) });
    }
  };
  const link = (node, parent) => {
    node.parent = parent;
    for (const child of node.children || []) link(child, node);
  };
  rebuild(holder);
  link(holder, null);
  for (const child of holder.children) document.appendChild(build(document, child));
  return document;
}
