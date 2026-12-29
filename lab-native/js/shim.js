(function () {
  const g = globalThis;
  const timers = [];
  let clock = 0;
  let next = 1;
  const failures = [];
  const logs = [];
  const note = (e) => {
    const text = String((e && e.message) || e);
    if (!failures.includes(text)) failures.push(text);
  };
  const fixed = (name, value) => Object.defineProperty(g, name, { value, writable: false, configurable: true, enumerable: false });
  fixed("__fail", note);
  fixed("__failures", () => failures.join("; "));
  fixed("__logs", () => logs.join("\n"));

  const add = (fn, delay, every) => {
    const id = next++;
    timers.push({ id, at: clock + Math.max(0, Number(delay) || 0), fn, every });
    return id;
  };
  const drop = (id) => {
    const i = timers.findIndex((t) => t.id === id);
    if (i >= 0) timers.splice(i, 1);
  };
  const tick = (limit) => {
    if (!timers.length) return false;
    let best = 0;
    for (let i = 1; i < timers.length; i++) if (timers[i].at < timers[best].at || (timers[i].at === timers[best].at && timers[i].id < timers[best].id)) best = i;
    const t = timers[best];
    if (t.at > limit) return false;
    clock = t.at;
    if (t.every === undefined) timers.splice(best, 1);
    else t.at = clock + Math.max(1, t.every);
    inPage = true;
    try {
      t.fn();
    } catch (e) {
      note(e);
    }
    inPage = false;
    return true;
  };
  fixed("__tick", () => tick(5000));
  fixed("__settle", () => {
    for (let i = 0; i < 20 && tick(clock + 50); i++) {}
    return true;
  });

  const console = {};
  for (const level of ["log", "info", "warn", "error", "debug", "trace"]) {
    console[level] = (...parts) => {
      if (logs.length < 100) logs.push(parts.map((p) => (typeof p === "string" ? p : String(p))).join(" "));
    };
  }
  console.dir = console.log;
  console.table = console.log;
  console.group = console.log;
  console.groupEnd = () => {};
  console.time = () => {};
  console.timeEnd = () => {};
  console.assert = () => {};
  fixed("console", console);
  fixed("print", console.log);

  let windowDispatch = () => {};
  let inPage = false;
  let clockRead = false;
  fixed("__enter", () => {
    inPage = true;
  });
  fixed("__leave", () => {
    inPage = false;
  });
  fixed("__clocked", () => clockRead);
  const RealDate = g.Date;
  const now = () => {
    if (inPage) clockRead = true;
    return clock;
  };
  fixed("performance", { now, timeOrigin: 0, mark: () => {}, measure: () => {} });

  const inline = (document) => {
    for (const element of document.querySelectorAll("*")) {
      for (const attribute of Array.from(element.attributes || [])) {
        if (!/^on[a-z]+$/.test(attribute.name)) continue;
        const handler = attribute.value;
        element.removeAttribute(attribute.name);
        try {
          element.addEventListener(attribute.name.slice(2), function (event) {
            try {
              new Function("event", handler).call(this, event);
            } catch (e) {
              note(e);
            }
          });
        } catch (e) {
          note(e);
        }
      }
    }
  };

  const buildFromTree = (tokens) => {
    const win = g.__parseHTML("<!doctype html><html><head></head><body></body></html>");
    const document = win.document;
    const stack = [document];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      const parent = stack[stack.length - 1];
      const kind = token[0];
      if (kind === 1) {
        const name = String(token[1] || "").toLowerCase();
        let element;
        if (name === "html" && document.documentElement) {
          element = document.documentElement;
        } else if (name === "head" && document.head) {
          element = document.head;
        } else if (name === "body" && document.body) {
          element = document.body;
        } else {
          try {
            element = document.createElement(token[1]);
          } catch (e) {
            continue;
          }
          parent.appendChild(element);
        }
        for (let a = 2; a + 1 < token.length; a += 2) {
          try {
            element.setAttribute(token[a], token[a + 1]);
          } catch (e) {}
        }
        stack.push(element);
      } else if (kind === 2) {
        if (stack.length > 1) stack.pop();
      } else if (kind === 3) {
        parent.appendChild(document.createTextNode(token[1]));
      } else if (kind === 4) {
        parent.appendChild(document.createComment(token[1]));
      }
    }
    return win;
  };

  fixed("__boot", (html, origin, path) => {
    const win = html.charCodeAt(0) === 1 ? buildFromTree(JSON.parse(html.slice(1))) : g.__parseHTML(html);
    const document = win.document;
    fixed("document", document);
    for (const block of Array.from(document.querySelectorAll("noscript"))) {
      const raw = typeof block.innerHTML === "string" ? block.innerHTML : block.textContent || "";
      while (block.firstChild) block.removeChild(block.firstChild);
      if (raw) block.appendChild(document.createTextNode(raw));
    }
    for (const frame of document.querySelectorAll("iframe")) {
      const decline = () => {
        note("iframe content needs a browsing context this engine does not have");
        throw new Error("iframe content needs a browsing context this engine does not have");
      };
      Object.defineProperty(frame, "contentDocument", { configurable: true, get: decline });
      Object.defineProperty(frame, "contentWindow", { configurable: true, get: decline });
    }
    for (const name of ["Node", "Element", "HTMLElement", "SVGElement", "Text", "Comment", "DocumentFragment", "Event", "CustomEvent", "EventTarget", "MutationObserver", "customElements", "NodeFilter", "DOMParser", "HTMLInputElement", "HTMLTemplateElement", "HTMLIFrameElement", "HTMLSelectElement", "HTMLFormElement"]) {
      const value = win[name];
      if (value !== undefined) fixed(name, value);
    }
    if (typeof win.DOMParser === "function") {
      const RealParser = win.DOMParser;
      class SpindleDOMParser {
        parseFromString(source, type) {
          const kind = String(type || "text/html").toLowerCase();
          let text = String(source);
          if (kind === "text/html" && !/<html[\s>]/i.test(text)) text = "<html><head></head><body>" + text + "</body></html>";
          return new RealParser().parseFromString(text, type);
        }
      }
      fixed("DOMParser", SpindleDOMParser);
    }
    const hub = new g.EventTarget();
    const dispatch = hub.dispatchEvent.bind(hub);
    const namedWindow = new Proxy(g, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && !(prop in target)) {
          const byId = document.getElementById(prop);
          if (byId) return byId;
          const byName = document.querySelector('form[name="' + prop.replace(/"/g, '\\"') + '"], img[name="' + prop.replace(/"/g, '\\"') + '"], embed[name="' + prop.replace(/"/g, '\\"') + '"], object[name="' + prop.replace(/"/g, '\\"') + '"], iframe[name="' + prop.replace(/"/g, '\\"') + '"]');
          if (byName) return byName;
        }
        return Reflect.get(target, prop, receiver);
      },
      has(target, prop) {
        return prop in target || (typeof prop === "string" && !!(document.getElementById(prop) || document.querySelector('form[name="' + prop.replace(/"/g, '\\"') + '"], img[name="' + prop.replace(/"/g, '\\"') + '"], embed[name="' + prop.replace(/"/g, '\\"') + '"], object[name="' + prop.replace(/"/g, '\\"') + '"], iframe[name="' + prop.replace(/"/g, '\\"') + '"]')));
      },
    });
    fixed("window", namedWindow);
    fixed("self", g);
    fixed("addEventListener", hub.addEventListener.bind(hub));
    fixed("removeEventListener", hub.removeEventListener.bind(hub));
    fixed("dispatchEvent", dispatch);
    windowDispatch = dispatch;
    const original = g.EventTarget.prototype.dispatchEvent;
    g.EventTarget.prototype.dispatchEvent = function (event) {
      const result = original.call(this, event);
      if (event && event.bubbles && this !== g && this !== document && !event.__toWindow) {
        event.__toWindow = true;
        try {
          dispatch(event);
        } catch (e) {
          note(e);
        }
      }
      return result;
    };
    const documentDispatch = document.dispatchEvent.bind(document);
    document.dispatchEvent = function (event) {
      const result = documentDispatch(event);
      if (event && event.bubbles && !event.__toWindow) {
        event.__toWindow = true;
        try {
          dispatch(event);
        } catch (e) {
          note(e);
        }
      }
      return result;
    };
    fixed("setTimeout", (fn, delay, ...args) => add(() => fn(...args), delay));
    fixed("setInterval", (fn, delay, ...args) => add(() => fn(...args), delay, Number(delay) || 0));
    fixed("clearTimeout", drop);
    fixed("clearInterval", drop);
    fixed("requestAnimationFrame", (fn) => add(() => fn(clock), 16));
    fixed("cancelAnimationFrame", drop);
    fixed("queueMicrotask", (fn) => {
      Promise.resolve().then(fn).catch(note);
    });

  const URLSearchParams = class {
    constructor(init) {
      this._pairs = [];
      if (typeof init === "string") {
        const text = init.startsWith("?") ? init.slice(1) : init;
        for (const part of text.split("&")) {
          if (!part) continue;
          const [rawKey, rawValue = ""] = part.split("=");
          this._pairs.push([decodeURIComponent(rawKey.replace(/\+/g, " ")), decodeURIComponent(rawValue.replace(/\+/g, " "))]);
        }
      } else if (init && typeof init === "object") {
        for (const [key, value] of Object.entries(init)) this._pairs.push([String(key), String(value)]);
      }
    }
    get size() {
      return this._pairs.length;
    }
    get(key) {
      const hit = this._pairs.find(([name]) => name === String(key));
      return hit ? hit[1] : null;
    }
    getAll(key) {
      return this._pairs.filter(([name]) => name === String(key)).map(([, value]) => value);
    }
    has(key) {
      return this._pairs.some(([name]) => name === String(key));
    }
    append(key, value) {
      this._pairs.push([String(key), String(value)]);
    }
    set(key, value) {
      const first = this._pairs.findIndex(([name]) => name === String(key));
      if (first < 0) {
        this._pairs.push([String(key), String(value)]);
        return;
      }
      this._pairs[first] = [String(key), String(value)];
      this._pairs = this._pairs.filter(([name], i) => name !== String(key) || i === first);
    }
    delete(key) {
      this._pairs = this._pairs.filter(([name]) => name !== String(key));
    }
    sort() {
      this._pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    }
    forEach(fn, scope) {
      for (const [key, value] of this._pairs) fn.call(scope, value, key, this);
    }
    *entries() {
      yield* this._pairs;
    }
    *keys() {
      for (const [key] of this._pairs) yield key;
    }
    *values() {
      for (const [, value] of this._pairs) yield value;
    }
    [Symbol.iterator]() {
      return this.entries();
    }
    toString() {
      return this._pairs.map(([key, value]) => encodeURIComponent(key).replace(/%20/g, "+") + "=" + encodeURIComponent(value).replace(/%20/g, "+")).join("&");
    }
  };
  const empty = () => ({ protocol: "http:", host: "", pathname: "/", search: "", hash: "" });
  const splitURL = (text, base) => {
    let rest = String(text).trim();
    let protocol = base.protocol;
    let host = base.host;
    let pathname = base.pathname;
    let search = base.search;
    let hash = "";
    let absolute = false;
    const hashAt = rest.indexOf("#");
    if (hashAt >= 0) {
      hash = rest.slice(hashAt);
      rest = rest.slice(0, hashAt);
    }
    const scheme = /^([a-z][a-z0-9+.-]*:)/i.exec(rest);
    if (scheme) {
      absolute = true;
      protocol = scheme[1].toLowerCase();
      rest = rest.slice(scheme[1].length);
      pathname = "/";
      search = "";
      if (rest.startsWith("//")) {
        rest = rest.slice(2);
        const slash = rest.indexOf("/");
        host = slash < 0 ? rest : rest.slice(0, slash);
        rest = slash < 0 ? "" : rest.slice(slash);
      }
    } else if (rest.startsWith("//")) {
      absolute = true;
      rest = rest.slice(2);
      const slash = rest.indexOf("/");
      host = slash < 0 ? rest : rest.slice(0, slash);
      rest = slash < 0 ? "" : rest.slice(slash);
      pathname = "/";
      search = "";
    }
    const queryAt = rest.indexOf("?");
    if (queryAt >= 0) {
      search = rest.slice(queryAt);
      rest = rest.slice(0, queryAt);
    } else if (absolute) {
      search = "";
    }
    if (rest.startsWith("/")) pathname = rest;
    else if (rest) pathname = (pathname.slice(0, pathname.lastIndexOf("/") + 1) || "/") + rest;
    const stack = [];
    for (const piece of pathname.split("/")) {
      if (piece === "" || piece === ".") continue;
      if (piece === "..") stack.pop();
      else stack.push(piece);
    }
    const trailing = pathname.endsWith("/") && stack.length > 0;
    pathname = "/" + stack.join("/") + (trailing ? "/" : "");
    return { protocol, host, pathname, search, hash };
  };
  const URL = class {
    constructor(text, base) {
      const parts = splitURL(String(text), base === undefined ? empty() : splitURL(String(base), empty()));
      this.protocol = parts.protocol;
      this.host = parts.host;
      this.hostname = parts.host.split(":")[0];
      this.port = parts.host.split(":")[1] || "";
      this.pathname = parts.pathname;
      this.search = parts.search;
      this.hash = parts.hash;
      this.origin = this.protocol + "//" + this.host;
      this.searchParams = new URLSearchParams(this.search);
    }
    get href() {
      return this.protocol + "//" + this.host + this.pathname + this.search + this.hash;
    }
    toString() {
      return this.href;
    }
    toJSON() {
      return this.href;
    }
  };
    const location = {
      origin,
      pathname: path,
      href: origin + path,
      search: "",
      protocol: "http:",
      host: origin.slice(7),
      hostname: origin.slice(7).split(":")[0],
      port: origin.split(":")[2] || "",
      toString: () => origin + path,
    };
    let hashValue = "";
    const setHash = (next) => {
      const text = String(next);
      hashValue = text === "" || text.startsWith("#") ? text : "#" + text;
      location.href = origin + location.pathname + location.search + hashValue;
      location.toString = () => location.href;
    };
    Object.defineProperty(location, "hash", {
      enumerable: true,
      configurable: true,
      get() {
        return hashValue;
      },
      set(value) {
        const before = hashValue;
        setHash(value);
        if (hashValue === before) return;
        const event = new g.Event("hashchange");
        event.oldURL = origin + location.pathname + location.search + before;
        event.newURL = location.href;
        try {
          windowDispatch(event);
        } catch (e) {
          note(e);
        }
      },
    });
    fixed("location", location);
    let historyLength = 1;
    const settle = (next, url) => {
      const resolved = new URL(url === undefined ? location.href : String(url), location.href);
      location.pathname = resolved.pathname;
      location.search = resolved.search;
      hashValue = resolved.hash;
      location.href = resolved.href;
      location.toString = () => resolved.href;
    };
    fixed("history", {
      get length() {
        note("history.length depends on where the browser came from");
        throw new Error("history.length depends on where the browser came from");
      },
      state: null,
      pushState(state, _title, url) {
        historyLength += 1;
        this.state = state;
        settle(this, url);
      },
      replaceState(state, _title, url) {
        this.state = state;
        settle(this, url);
      },
      back() {},
      forward() {},
      go() {},
      scrollRestoration: "auto",
    });
    fixed("URL", URL);
    fixed("URLSearchParams", URLSearchParams);
    fixed("navigator", { userAgent: "Spindle-lab", language: "en-GB", languages: ["en-GB"], onLine: true, platform: "Linux", cookieEnabled: false });
    fixed("innerWidth", 1280);
    fixed("innerHeight", 800);
    fixed("outerWidth", 1280);
    fixed("outerHeight", 720);
    fixed("devicePixelRatio", 1);
    fixed("scrollX", 0);
    fixed("scrollY", 0);
    fixed("screen", { width: 1280, height: 800, availWidth: 1280, availHeight: 800 });
    const localeDecline = (what) => {
      note("locale-specific " + what + " output needs locale data this engine does not have");
      throw new Error("locale-specific " + what + " output needs locale data this engine does not have");
    };
    const localeGiven = (locale) => locale !== undefined && locale !== null && !(Array.isArray(locale) && !locale.length);
    const usLocale = (tag) => {
      const core = String(tag || "").toLowerCase().replace(/-/g, "_").split(".")[0];
      const parts = core.split("_");
      if (!parts[0] || parts[0] === "c" || parts[0] === "posix") return true;
      if (parts[0] !== "en") return false;
      return parts.length < 2 || parts[1] === "" || parts[1] === "us";
    };
    const defaultLocaleIsUS = (engineTag) => usLocale(typeof g.__locale === "function" ? g.__locale() : "C") && usLocale(engineTag);
    for (const name of ["NumberFormat", "DateTimeFormat", "Collator", "RelativeTimeFormat", "PluralRules"]) {
      const Real = g.Intl && g.Intl[name];
      if (typeof Real !== "function") continue;
      const Wrapped = function (locale, options) {
        if (localeGiven(locale)) localeDecline("Intl." + name);
        const built = new Real(locale, options);
        const engineTag = built.resolvedOptions ? built.resolvedOptions().locale : "";
        if (!defaultLocaleIsUS(engineTag)) localeDecline("Intl." + name + " default locale");
        return built;
      };
      Wrapped.prototype = Real.prototype;
      Object.defineProperty(g.Intl, name, { value: Wrapped, writable: true, configurable: true });
    }
    for (const [target, names] of [[g.Date.prototype, ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"]], [g.Number.prototype, ["toLocaleString"]]]) {
      for (const name of names) {
        const real = target[name];
        if (typeof real !== "function") continue;
        Object.defineProperty(target, name, {
          configurable: true,
          writable: true,
          value: function (locale, options) {
            if (localeGiven(locale)) localeDecline("toLocaleString");
            if (!defaultLocaleIsUS()) localeDecline("toLocaleString default locale");
            return real.call(this, locale, options);
          },
        });
      }
    }
    const store = new Map();
    const session = new Map();
    fixed("localStorage", {
      getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
      setItem: (k, v) => {
        store.set(String(k), String(v));
      },
      removeItem: (k) => {
        store.delete(String(k));
      },
      clear: () => store.clear(),
      key: (i) => Array.from(store.keys())[i] ?? null,
      get length() {
        return store.size;
      },
    });
    fixed("sessionStorage", {
      getItem: (k) => (session.has(String(k)) ? session.get(String(k)) : null),
      setItem: (k, v) => {
        session.set(String(k), String(v));
      },
      removeItem: (k) => {
        session.delete(String(k));
      },
      clear: () => session.clear(),
      key: (i) => Array.from(session.keys())[i] ?? null,
      get length() {
        return session.size;
      },
    });

  class XMLHttpRequest {
    constructor() {
      this.readyState = 0;
      this.status = 0;
      this.statusText = "";
      this.responseText = "";
      this.response = "";
      this.responseType = "";
      this.onload = null;
      this.onerror = null;
      this.onreadystatechange = null;
      this._url = "";
    }
    open(method, url) {
      this._url = String(url);
      this.readyState = 1;
      if (typeof this.onreadystatechange === "function") this.onreadystatechange();
    }
    setRequestHeader() {}
    getResponseHeader() {
      return null;
    }
    abort() {}
    send() {
      const body = g.__read(this._url.split("#")[0]);
      const deliver = () => {
        if (body === null || body === undefined) {
          this.status = 404;
          this.statusText = "Not Found";
          this.responseText = "";
          this.response = "";
        } else {
          this.status = 200;
          this.statusText = "OK";
          this.responseText = body;
          this.response = body;
        }
        this.readyState = 4;
        if (typeof this.onreadystatechange === "function") this.onreadystatechange();
        if (typeof this.onload === "function") this.onload();
      };
      add(deliver, 0);
    }
  }
    fixed("XMLHttpRequest", XMLHttpRequest);
    fixed("fetch", (input) =>
      new Promise((resolve, reject) => {
        const text = String(input);
        let target = text;
        if (/^[a-z]+:\/\//i.test(text)) {
          if (text.indexOf(origin + "/") !== 0) return reject(new TypeError("fetch failed: cross-origin"));
          target = text.slice(origin.length);
        }
        const body = g.__read(target.split("#")[0]);
        if (body === null || body === undefined) {
          return resolve({ ok: false, status: 404, statusText: "Not Found", url: origin + target, text: () => Promise.resolve(""), json: () => Promise.reject(new SyntaxError("Unexpected end of JSON input")) });
        }
        resolve({
          ok: true,
          status: 200,
          statusText: "OK",
          url: origin + target,
          headers: { get: () => "application/json" },
          text: () => Promise.resolve(body),
          json: () => Promise.resolve().then(() => JSON.parse(body)),
        });
      })
    );

  // A small style engine: it reads the document's style elements and inline
  // style attributes, applies a subset of selectors, and answers only the
  // properties it can compute. Anything else is recorded as unsupported, so a
  // page that needs a real cascade declines instead of guessing.
  const known = new Set(["display", "visibility", "width", "height", "padding", "padding-top", "padding-right", "padding-bottom", "padding-left", "margin", "margin-top", "margin-right", "margin-bottom", "margin-left", "border-width", "color", "font-size", "text-align", "position", "overflow", "opacity"]);
  const defaults = { display: "block", visibility: "visible", "background-color": "rgba(0, 0, 0, 0)", position: "static", overflow: "visible", opacity: "1", color: "rgb(0, 0, 0)", "font-size": "16px", "font-style": "normal", "font-weight": "400", "line-height": "normal", "text-decoration-style": "solid", "text-decoration-thickness": "auto", "text-align": "start", width: "auto", height: "auto", float: "none", clear: "none", "z-index": "auto", "border-style": "none", "border-color": "rgb(0, 0, 0)", "text-decoration-line": "none", "letter-spacing": "normal", "word-spacing": "normal", transform: "none", "transition-duration": "0s", "list-style-type": "disc", "list-style-position": "outside", "outline-width": "0px", "outline-style": "none", "outline-offset": "0px" };
  const inlineTags = new Set(["a", "span", "b", "i", "em", "strong", "code", "small", "label", "button", "img", "input", "select", "textarea", "br"]);
  const px = (value) => {
    if (value === undefined || value === null || value === "") return null;
    const text = String(value).trim();
    if (text === "auto" || text === "initial" || text === "inherit" || text === "none") return null;
    const match = /^(-?[0-9.]+)(px)?$/.exec(text);
    if (!match) return null;
    return parseFloat(match[1]);
  };
  const sides = ["top", "right", "bottom", "left"];
  const tokens = (value) => {
    const out = [];
    let depth = 0;
    let current = "";
    for (const character of String(value)) {
      if (character === "(") depth += 1;
      if (character === ")") depth -= 1;
      if (/\s/.test(character) && depth === 0) {
        if (current) out.push(current);
        current = "";
        continue;
      }
      current += character;
    }
    if (current) out.push(current);
    return out;
  };
  const colourFunctions = (text) => {
    let out = String(text);
    for (let round = 0; round < 8 && out.includes("light-dark("); round += 1) {
      const at = out.indexOf("light-dark(");
      let nesting = 0;
      let end = -1;
      for (let i = at + 10; i < out.length; i += 1) {
        if (out[i] === "(") nesting += 1;
        else if (out[i] === ")") { nesting -= 1; if (nesting === 0) { end = i; break; } }
      }
      if (end < 0) break;
      const inner = out.slice(at + 11, end);
      const parts = splitTopLevel(inner, ",");
      const picked = parts.length > 1 ? parts[0].trim() : inner.trim();
      out = out.slice(0, at) + picked + out.slice(end + 1);
    }
    return out;
  };
  const expand = (out, name, value) => {
    if (typeof value === "string" && value.includes("light-dark(")) value = colourFunctions(value);
    if (name === "transition") {
      const items = String(value).split(",").map((item) => item.trim()).filter(Boolean);
      if (!items.length) return;
      const durations = [];
      const delays = [];
      const properties = [];
      const timings = [];
      const timingKeywords = ["linear", "ease", "ease-in", "ease-out", "ease-in-out", "step-start", "step-end"];
      for (const item of items) {
        const times = item.match(/(\d+(?:\.\d+)?)(m?s)\b/g) || [];
        const parts = item.split(/\s+/).filter(Boolean);
        const keyword = parts.find((part) => timingKeywords.includes(part));
        const property = parts.find((part) => !/^\d/.test(part) && !timingKeywords.includes(part) && !/^(cubic-bezier|steps)\(/.test(part));
        const seconds = (raw) => {
          const text = String(raw || "0s");
          const ms = /^([\d.]+)ms$/.exec(text);
          if (ms) return Number(ms[1]) / 1000 + "s";
          return /^[\d.]+s$/.test(text) ? text : "0s";
        };
        durations.push(seconds(times[0]));
        delays.push(seconds(times[1]));
        timings.push(keyword || (parts.find((part) => /^(cubic-bezier|steps)\(/.test(part)) || "ease"));
        properties.push(property || "all");
      }
      out["transition-duration"] = durations.join(", ");
      out["transition-delay"] = delays.join(", ");
      out["transition-timing-function"] = timings.join(", ");
      out["transition-property"] = properties.join(", ");
      return;
    }
    if (name === "padding" || name === "margin" || name === "border-width" || name === "border-style" || name === "border-color") {
      const parts = value.split(/\s+/).filter(Boolean);
      if (!parts.length || parts.length > 4) return;
      const picked = [parts[0], parts[1] || parts[0], parts[2] || parts[0], parts[3] || parts[1] || parts[0]];
      sides.forEach((side, index) => {
        out[name.startsWith("border-") ? "border-" + side + "-" + name.slice(7) : name + "-" + side] = picked[index];
      });
      return;
    }
    if (name === "border") {
      const width = /(\d+(?:\.\d+)?)px/.exec(value);
      const style = /\b(solid|dashed|dotted|double|none|hidden)\b/.exec(value);
      const color = /(rgb\([^)]*\)|#[0-9a-f]{3,8}|[a-z]+)$/i.exec(value.trim());
      if (width) sides.forEach((side) => { out["border-" + side + "-width"] = width[1] + "px"; });
      if (style) sides.forEach((side) => { out["border-" + side + "-style"] = style[1]; });
      if (color && !["solid", "dashed", "dotted", "double", "none", "hidden"].includes(color[1].toLowerCase())) sides.forEach((side) => { out["border-" + side + "-color"] = color[1]; });
      return;
    }
    if (name === "list-style") {
      const kind = /\b(none|disc|circle|square|decimal|lower-alpha|upper-alpha|lower-roman|upper-roman)\b/.exec(value);
      const position = /\b(inside|outside)\b/.exec(value);
      out["list-style-type"] = kind ? kind[1] : value;
      if (position) out["list-style-position"] = position[1];
      return;
    }
    if (name === "outline") {
      const width = /(-?[0-9.]+)px/.exec(value);
      const style = /\b(solid|dashed|dotted|double|groove|ridge|inset|outset|none|hidden|auto)\b/.exec(value);
      const colour = tokens(value).find((part) => /^(rgba?|hsla?)\(/i.test(part) || /^#[0-9a-f]{3,8}$/i.test(part) || colourNames[part.toLowerCase()]);
      out["outline-width"] = width ? width[1] + "px" : "3px";
      out["outline-style"] = style ? style[1] : "none";
      if (colour) out["outline-color"] = normaliseColour(colour);
      return;
    }
    if (name === "overflow") {
      const parts = value.split(/\s+/).filter(Boolean);
      if (!parts.length) return;
      out["overflow-x"] = parts[0];
      out["overflow-y"] = parts[1] || parts[0];
      out.overflow = parts[1] && parts[1] !== parts[0] ? parts[0] + " " + parts[1] : parts[0];
      return;
    }
    if (name === "background") {
      const colour = tokens(value).find((part) => /^(rgba?|hsla?)\(/i.test(part) || /^#[0-9a-f]{3,8}$/i.test(part) || colourNames[part.toLowerCase()]);
      if (colour) out["background-color"] = normaliseColour(colour);
      return;
    }
    if (name === "text-decoration") {
      if (value.toLowerCase() === "none") {
        out["text-decoration-line"] = "none";
        return;
      }
      const lines = [];
      const thicknesses = [];
      let style = null;
      let colour = null;
      for (const part of tokens(value)) {
        const lower = part.toLowerCase();
        if (["underline", "overline", "line-through", "blink"].includes(lower)) { lines.push(lower); continue; }
        if (["solid", "double", "dotted", "dashed", "wavy"].includes(lower)) { style = lower; continue; }
        if (lower === "auto" || lower === "from-font" || /^-?[0-9.]+(px|em|rem|%)$/.test(lower)) { thicknesses.push(lower); continue; }
        colour = part;
      }
      if (!lines.length && !style && !colour && !thicknesses.length) {
        out[name] = value;
        return;
      }
      out["text-decoration-line"] = lines.length ? lines.join(" ") : "none";
      if (style) out["text-decoration-style"] = style;
      if (thicknesses.length) out["text-decoration-thickness"] = thicknesses[0];
      if (colour) out["text-decoration-color"] = normaliseColour(colour);
      return;
    }
    if (name === "font") {
      const parts = value.split(/\s+/).filter(Boolean);
      const at = parts.findIndex((part) => /^-?[0-9.]+[a-z%]*(?:\/-?[0-9.]+[a-z%]*)?$/i.test(part));
      if (at < 0) {
        out[name] = value;
        return;
      }
      const [size, line] = parts[at].split("/");
      const before = parts.slice(0, at).map((part) => part.toLowerCase());
      const family = parts.slice(at + 1).join(" ");
      out["font-size"] = size;
      out["font-style"] = before.includes("italic") ? "italic" : before.includes("oblique") ? "oblique" : "normal";
      const weight = before.find((part) => /^(bold|bolder|lighter|[1-9]00)$/.test(part));
      out["font-weight"] = weight === "bold" ? "700" : weight || "400";
      if (line !== undefined) out["line-height"] = /^[0-9.]+$/.test(line) ? parseFloat(line) * parseFloat(size) + "px" : line;
      if (family) out["font-family"] = family.replace(/\s*,\s*/g, ", ");
      return;
    }
    if (name === "border-radius") {
      if (value.includes("/")) {
        out[name] = value;
        return;
      }
      const parts = value.split(/\s+/).filter(Boolean);
      if (!parts.length || parts.length > 4) return;
      const picked = [parts[0], parts[1] || parts[0], parts[2] || parts[0], parts[3] || parts[1] || parts[0]];
      ["top-left", "top-right", "bottom-right", "bottom-left"].forEach((corner, index) => {
        out["border-" + corner + "-radius"] = picked[index];
      });
      return;
    }
    if (name === "box-shadow") {
      if (value.trim().toLowerCase() === "none") {
        out["box-shadow"] = "none";
        return;
      }
      const shadows = [];
      let depth = 0;
      let current = "";
      for (const character of value) {
        if (character === "(") depth += 1;
        if (character === ")") depth -= 1;
        if (character === "," && depth === 0) {
          shadows.push(current);
          current = "";
          continue;
        }
        current += character;
      }
      if (current.trim()) shadows.push(current);
      out["box-shadow"] = shadows.map((shadow) => {
        const parts = tokens(shadow);
        const lengths = [];
        let colour = null;
        let inset = false;
        for (const part of parts) {
          if (part.toLowerCase() === "inset") { inset = true; continue; }
          if (/^-?[0-9.]+(px|em|rem)$/i.test(part)) { lengths.push(part); continue; }
          colour = part;
        }
        if (lengths.length < 2) return value;
        const offsets = [lengths[0], lengths[1], lengths[2] || "0px", lengths[3] || "0px"];
        return (colour ? normaliseColour(colour) + " " : "") + offsets.join(" ") + (inset ? " inset" : "");
      }).join(", ");
      return;
    }
    if (name === "text-shadow") {
      if (value.trim().toLowerCase() === "none") {
        out["text-shadow"] = "none";
        return;
      }
      const shadows = [];
      let depth = 0;
      let current = "";
      for (const character of value) {
        if (character === "(") depth += 1;
        if (character === ")") depth -= 1;
        if (character === "," && depth === 0) {
          shadows.push(current);
          current = "";
          continue;
        }
        current += character;
      }
      if (current.trim()) shadows.push(current);
      out["text-shadow"] = shadows.map((shadow) => {
        const lengths = [];
        let colour = null;
        for (const part of tokens(shadow)) {
          if (/^-?[0-9.]+(px|em|rem)$/i.test(part)) { lengths.push(part); continue; }
          colour = part;
        }
        if (lengths.length < 2) return value;
        const offsets = [lengths[0], lengths[1], lengths[2] || "0px"];
        return (colour ? normaliseColour(colour) + " " : "") + offsets.join(" ");
      }).join(", ");
      return;
    }
    if (name === "font-weight") {
      out["font-weight"] = value === "bold" ? "700" : value === "normal" ? "400" : value;
      return;
    }
    out[name] = value;
  };
  const rootSelector = (selector) => /(^|,)\s*(:root|html)\s*(,|$)/.test(String(selector));
  const declarations = (text, seedCustoms) => {
    const out = {};
    const parts = String(text).split(";");
    if (!seedCustoms) {
      for (const part of parts) {
        const at = part.indexOf(":");
        if (at < 0) continue;
        const name = part.slice(0, at).trim().toLowerCase();
        if (!name.startsWith("--")) continue;
        const value = part.slice(at + 1).trim();
        if (value && elementValues[name] === undefined) elementValues[name] = value;
      }
    }
    if (seedCustoms) {
      for (const part of parts) {
        const at = part.indexOf(":");
        if (at < 0) continue;
        const name = part.slice(0, at).trim().toLowerCase();
        if (!name.startsWith("--")) continue;
        const value = part.slice(at + 1).trim();
        if (value) customs[name] = value;
      }
    }
    for (const part of parts) {
      const at = part.indexOf(":");
      if (at < 0) continue;
      let name = part.slice(0, at).trim().toLowerCase();
      let value = part.slice(at + 1).trim();
      if (!name || !value) continue;
      if (/!\s*important$/i.test(value)) {
        value = value.replace(/!\s*important$/i, "").trim();
        name = "!" + name;
      }
      if (name.startsWith("--")) {
        out[name] = value;
        continue;
      }
      try {
        expand(out, name, withVars(value));
      } catch (error) {
        // an undefined custom property makes the declaration invalid, as in a browser
      }
    }
    return out;
  };
  const specificity = (selector) => {
    const ids = (selector.match(/#[A-Za-z0-9_-]+/g) || []).length;
    const classes = (selector.match(/\.[A-Za-z0-9_-]+|\[[^\]]+\]|:[a-z-]+/gi) || []).length;
    const tags = (selector.replace(/[#.\[][^\s]*/g, " ").match(/[a-z][a-z0-9-]*/gi) || []).length;
    return ids * 100 + classes * 10 + tags;
  };
  let styleCache = new WeakMap();
  let elementValues = {};
  const rawFontSize = new WeakMap();
  let customs = {};
  const splitTopLevel = (text, separators) => {
    const out = [];
    let depth = 0;
    let held = "";
    for (const character of String(text)) {
      if (character === "(" || character === "[") depth += 1;
      if (character === ")" || character === "]") depth -= 1;
      if (depth === 0 && separators.includes(character)) { out.push(held); held = ""; continue; }
      held += character;
    }
    out.push(held);
    return out;
  };
  const INVALID = "\u0000invalid";
  const withVars = (value) => {
    if (typeof value !== "string" || !value.includes("var(")) return value;
    const walk = (text, depth) => {
      if (depth > 12 || !String(text).includes("var(")) return text;
      let out = "";
      let index = 0;
      for (;;) {
        const at = text.indexOf("var(", index);
        if (at < 0) { out += text.slice(index); break; }
        out += text.slice(index, at);
        let nesting = 0;
        let end = -1;
        for (let i = at + 3; i < text.length; i++) {
          if (text[i] === "(") nesting += 1;
          else if (text[i] === ")") { nesting -= 1; if (nesting === 0) { end = i; break; } }
        }
        if (end < 0) { out += text.slice(at); break; }
        const parts = splitTopLevel(text.slice(at + 4, end), ",");
        const name = parts[0].trim();
        const fallback = parts.length > 1 ? parts.slice(1).join(",").trim() : undefined;
        const resolve = (property) => {
          const raw = customs[property] !== undefined ? customs[property] : elementValues[property];
          if (raw === undefined) return undefined;
          const trimmed = String(raw).trim();
          if (trimmed === "" || trimmed === "initial" || trimmed === "unset") return INVALID;
          try {
            const expanded = walk(raw, depth + 1);
            return expanded.includes(INVALID) ? INVALID : expanded;
          } catch (error) {
            return INVALID;
          }
        };
        let replacement = resolve(name);
        if (replacement === undefined || replacement === INVALID) {
          if (fallback !== undefined) {
            replacement = walk(fallback, depth + 1);
            if (replacement.includes(INVALID)) throw new Error("custom property " + name + " is invalid here");
          } else {
            throw new Error("custom property " + name + " has no value this engine can see");
          }
        }
        out += replacement;
        index = end + 1;
      }
      return out;
    };
    const answer = walk(String(value), 0);
    if (answer.includes(INVALID)) throw new Error("a custom property here is invalid, as a browser would treat it");
    return answer;
  };
  const siblings = (element) => Array.from(element.parentElement ? element.parentElement.children : []);
  const stateful = [":hover", ":focus", ":active", ":visited", ":focus-within", ":focus-visible", ":target"];
  const formDisabled = (element) => {
    if (element.hasAttribute && element.hasAttribute("disabled")) return true;
    let node = element.parentElement;
    while (node) {
      if (node.tagName && node.tagName.toLowerCase() === "fieldset" && node.hasAttribute("disabled")) {
        const legend = Array.from(node.children).find((child) => child.tagName && child.tagName.toLowerCase() === "legend");
        if (!legend || !legend.contains(element)) return true;
      }
      node = node.parentElement;
    }
    return false;
  };
  const nthIndex = (expression, position) => {
    const text = String(expression).replace(/\s+/g, "").toLowerCase();
    if (text === "odd") return position % 2 === 1;
    if (text === "even") return position % 2 === 0;
    if (/^[+-]?\d+$/.test(text)) return position === Number(text);
    const step = /^([+-]?\d*)n([+-]\d+)?$/.exec(text);
    if (!step) return null;
    const a = step[1] === "" || step[1] === "+" ? 1 : step[1] === "-" ? -1 : Number(step[1]);
    const b = step[2] ? Number(step[2]) : 0;
    if (a === 0) return position === b;
    const delta = position - b;
    return delta % a === 0 && delta / a >= 0;
  };
  const pseudoOf = (element, raw) => {
    const name = raw.toLowerCase();
    const opens = (raw.match(/\(/g) || []).length;
    const closes = (raw.match(/\)/g) || []).length;
    if (opens !== closes) return null;
    const nth = /^:(nth-child|nth-of-type|nth-last-child|nth-last-of-type)\(([^)]*)\)$/.exec(name);
    if (name === ":root") return element === g.document.documentElement;
    if (name === ":first-child") return siblings(element)[0] === element;
    if (name === ":last-child") { const list = siblings(element); return list[list.length - 1] === element; }
    if (name === ":first-of-type" || name === ":last-of-type") {
      const same = siblings(element).filter((node) => node.tagName === element.tagName);
      return (name === ":first-of-type" ? same[0] : same[same.length - 1]) === element;
    }
    if (nth) {
      const typed = nth[1].includes("of-type");
      const list = typed ? siblings(element).filter((node) => node.tagName === element.tagName) : siblings(element);
      const at = list.indexOf(element);
      if (at < 0) return false;
      const fromEnd = nth[1].startsWith("nth-last");
      const verdict = nthIndex(nth[2], fromEnd ? list.length - at : at + 1);
      if (verdict === null) throw new Error("selector " + raw + " needs matching this engine does not do");
      return verdict;
    }
    if (name === ":only-child") return siblings(element).length === 1;
    if (name === ":only-of-type") return siblings(element).filter((node) => node.tagName === element.tagName).length === 1;
    if (name === ":empty") return element.childNodes.length === 0;
    if (name.startsWith(":has(")) {
      const inner = raw.slice(raw.indexOf("(") + 1, raw.lastIndexOf(")"));
      return descendants(element).some((child) => splitTopLevel(inner, ",").some((part) => matchesSimple(child, part.trim()) === true));
    }
    if (name.startsWith(":is(") || name.startsWith(":where(")) {
      const inner = raw.slice(raw.indexOf("(") + 1, raw.lastIndexOf(")"));
      return inner.split(",").some((part) => matchesSimple(element, part.trim()) === true);
    }
    if (name.startsWith(":not(")) return !(matchesSimple(element, raw.slice(5, raw.lastIndexOf(")"))));
    if (name === ":disabled") return formDisabled(element);
    if (name === ":enabled") return !formDisabled(element);
    if (name === ":checked") return element.hasAttribute("checked") || (element.tagName && element.tagName.toLowerCase() === "option" && element.hasAttribute("selected"));
    if (name === ":focus" || name === ":focus-visible" || name === ":focus-within") {
      const doc = g.document || element.ownerDocument || null;
      const active = doc ? doc.activeElement : null;
      if (!active) return false;
      if (name !== ":focus-within") return active === element;
      return active === element || (typeof element.contains === "function" && element.contains(active));
    }
    if (name === ":link") return element.tagName && element.tagName.toLowerCase() === "a" && element.hasAttribute("href");
    if (name === ":before" || name === ":after" || name === ":first-line" || name === ":first-letter") return false;
    if (name.startsWith(":-") || name === ":host" || name === ":host-context") return false;
    if (stateful.includes(name)) return false;
    throw new Error("selector " + raw + " needs matching this engine does not do");
  };
  const pseudoParts = (text) => {
    const out = [];
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] !== ":") continue;
      if (text[i + 1] === ":") { i += 1; continue; }
      let j = i + 1;
      while (j < text.length && /[a-z-]/i.test(text[j])) j += 1;
      if (j === i + 1) continue;
      let end = j;
      if (text[j] === "(") {
        let depth = 0;
        for (let k = j; k < text.length; k += 1) {
          if (text[k] === "(") depth += 1;
          else if (text[k] === ")") { depth -= 1; if (depth === 0) { end = k + 1; break; } }
        }
        if (end === j) end = text.length;
      }
      out.push(text.slice(i, end));
      i = end - 1;
    }
    return out;
  };
  const descendants = (element) => {
    const out = [];
    const visit = (node) => {
      for (const child of Array.from(node.children || [])) { out.push(child); visit(child); }
    };
    visit(element);
    return out;
  };
  const matchesSimple = (element, selector) => {
    const piece = selector.trim();
    if (!piece || piece === "*") return true;
    if (piece.includes(">")) {
      const parts = piece.split(/\s*>\s*/).map((part) => part.trim()).filter(Boolean);
      const last = parts[parts.length - 1];
      const rest = parts.slice(0, -1).join(" ").trim();
      if (!matchesSimple(element, last)) return false;
      if (!rest) return true;
      const parent = element.parentElement;
      return parent ? matchesSimple(parent, rest) : false;
    }
    const pseudoFree = piece.replace(/::?[a-z-]+\([^()]*(?:\([^()]*\)[^()]*)*\)/gi, "");
    const bare = pseudoFree.replace(/\[[^\]]*\]/g, "");
    if (bare.includes("+") || bare.includes("~")) return null;
    const splitTop = (text) => {
      const out = [];
      let depth = 0;
      let held = "";
      for (const character of String(text)) {
        if (character === "(" || character === "[") depth += 1;
        if (character === ")" || character === "]") depth -= 1;
        if (depth === 0 && /\s/.test(character)) {
          if (held) out.push(held);
          held = "";
          continue;
        }
        held += character;
      }
      if (held) out.push(held);
      return out;
    };
    const parts = splitTop(piece);
    if (parts.length > 1) {
      const rest = parts.slice(0, -1).join(" ");
      let held = element.parentElement;
      while (held && matchesSimple(held, rest) !== true) held = held.parentElement;
      if (!held) return false;
      return matchesSimple(element, parts[parts.length - 1]);
    }
    const tag = /^[a-z][a-z0-9-]*/i.exec(bare.trim());
    if (tag && element.tagName.toLowerCase() !== tag[0].toLowerCase()) return false;
    for (const cls of bare.match(/\.[A-Za-z0-9_-]+/g) || []) {
      if (!element.classList.contains(cls.slice(1))) return false;
    }
    const id = /#([A-Za-z0-9_-]+)/.exec(bare);
    if (id && element.id !== id[1]) return false;
    for (const pseudo of pseudoParts(piece)) {
      if (pseudo.startsWith("::")) continue;
      if (pseudoOf(element, pseudo) !== true) return false;
    }
    for (const attr of pseudoFree.match(/\[[^\]]+\]/g) || []) {
      const body = attr.slice(1, -1).trim();
      const parsed = /^([A-Za-z0-9_:.-]+)\s*(?:([~^$*|]?=)\s*("(?:[^"]*)"|'(?:[^']*)'|[^\s]+))?$/.exec(body);
      if (!parsed) return false;
      const name = parsed[1];
      const operator = parsed[2];
      const want = parsed[3] === undefined ? undefined : parsed[3].replace(/^["']|["']$/g, "");
      if (!element.hasAttribute(name)) return false;
      if (want === undefined) continue;
      const value = String(element.getAttribute(name));
      if (operator === "=") { if (value !== want) return false; }
      else if (operator === "^=") { if (want === "" || !value.startsWith(want)) return false; }
      else if (operator === "$=") { if (want === "" || !value.endsWith(want)) return false; }
      else if (operator === "*=") { if (want === "" || !value.includes(want)) return false; }
      else if (operator === "~=") { if (!value.split(/\s+/).includes(want)) return false; }
      else if (operator === "|=") { if (!(value === want || value.startsWith(want + "-"))) return false; }
    }
    return true;
  };
  const supportsValue = (property, value) => {
    const name = String(property).trim().toLowerCase();
    const text = String(value).trim().toLowerCase();
    const allowed = {
      display: ["block", "inline", "inline-block", "flex", "inline-flex", "grid", "inline-grid", "none", "table", "table-cell", "contents"],
      position: ["static", "relative", "absolute", "fixed", "sticky"],
      overflow: ["visible", "hidden", "scroll", "auto", "clip"],
      float: ["none", "left", "right"],
      clear: ["none", "left", "right", "both"],
      visibility: ["visible", "hidden", "collapse"],
      "text-align": ["start", "end", "left", "right", "center", "justify"],
      "box-sizing": ["content-box", "border-box"],
      "flex-direction": ["row", "row-reverse", "column", "column-reverse"],
      "justify-content": ["flex-start", "flex-end", "center", "space-between", "space-around", "space-evenly", "start", "end"],
      "align-items": ["stretch", "flex-start", "flex-end", "center", "baseline", "start", "end"],
    };
    if (allowed[name]) return allowed[name].includes(text);
    if (known.has(name) || defaults[name] !== undefined) return !/nonsense|invalid|unknown/.test(text);
    return false;
  };
  const stripConditionalBlocks = (text, mediaMatches) => {
    let out = String(text);
    for (;;) {
      const at = /@(media|supports)\s*([^{;]+)\{/i.exec(out);
      if (!at) return out;
      const start = at.index;
      let depth = 0;
      let end = -1;
      for (let i = start + at[0].length - 1; i < out.length; i++) {
        if (out[i] === "{") depth++;
        else if (out[i] === "}") {
          depth--;
          if (depth === 0) { end = i; break; }
        }
      }
      if (end < 0) return out;
      const inner = out.slice(start + at[0].length, end);
      const condition = at[2].trim();
      let holds;
      if (at[1].toLowerCase() === "media") {
        holds = mediaMatches(condition);
      } else {
        const declaration = /^\s*\(?\s*([A-Za-z-]+)\s*:\s*([^)]+)\)?\s*$/.exec(condition);
        holds = declaration ? supportsValue(declaration[1], declaration[2]) : false;
      }
      out = out.slice(0, start) + (holds ? inner : "") + out.slice(end + 1);
    }
  };
  const dropAtBlocks = (text, names) => {
    const pattern = new RegExp("@(?:" + names + ")\\b", "i");
    let out = String(text);
    for (;;) {
      const at = pattern.exec(out);
      if (!at) return out;
      const open = out.indexOf("{", at.index);
      if (open < 0) return out.slice(0, at.index);
      let depth = 1;
      let i = open + 1;
      while (i < out.length && depth > 0) {
        if (out[i] === "{") depth += 1;
        else if (out[i] === "}") depth -= 1;
        i += 1;
      }
      out = out.slice(0, at.index) + out.slice(i);
    }
  };
  const parseSheet = (text, mediaMatches) => {
    const rules = [];
    const uncommented = String(text).replace(/\/\*[\s\S]*?\*\//g, "");
    const cleaned = dropAtBlocks(stripConditionalBlocks(uncommented, mediaMatches || (() => true)), "font-face|keyframes|-webkit-keyframes|page|counter-style|font-feature-values");
    const seedPattern = /([^{}]+)\{([^{}]*)\}/g;
    let seed;
    while ((seed = seedPattern.exec(cleaned))) {
      const selector = seed[1].trim();
      if (!rootSelector(selector)) continue;
      for (const declaration of seed[2].split(";")) {
        const at = declaration.indexOf(":");
        if (at < 0) continue;
        const name = declaration.slice(0, at).trim();
        if (!name.startsWith("--")) continue;
        customs[name] = declaration.slice(at + 1).trim();
      }
    }
    const walk = (chunk, parentSelectors) => {
      let index = 0;
      while (index < chunk.length) {
        const open = chunk.indexOf("{", index);
        if (open < 0) break;
        const selectorText = chunk.slice(index, open).trim();
        let nesting = 0;
        let end = -1;
        for (let i = open; i < chunk.length; i += 1) {
          if (chunk[i] === "{") nesting += 1;
          else if (chunk[i] === "}") { nesting -= 1; if (nesting === 0) { end = i; break; } }
        }
        if (end < 0) break;
        const inside = chunk.slice(open + 1, end);
        const nestedAt = inside.indexOf("{");
        let ownText = inside;
        let nestedText = "";
        if (nestedAt >= 0) {
          const cut = inside.lastIndexOf(";", nestedAt);
          ownText = cut >= 0 ? inside.slice(0, cut + 1) : "";
          nestedText = cut >= 0 ? inside.slice(cut + 1) : inside;
        }
        if (selectorText.startsWith("@")) {
          if (nestedText) walk(nestedText, parentSelectors);
          index = end + 1;
          continue;
        }
        const ownSelectors = splitTopLevel(selectorText, ",").map((part) => part.trim()).filter(Boolean);
        let resolved = ownSelectors;
        if (parentSelectors) {
          resolved = [];
          for (const parent of parentSelectors) {
            for (const selector of ownSelectors) {
              resolved.push(selector.includes("&") ? selector.replace(/&/g, parent) : parent + " " + selector);
            }
          }
        }
        if (ownText.trim() && resolved.length) {
          const body = declarations(ownText, resolved.some(rootSelector));
          for (const selector of resolved) rules.push({ selector, body });
        }
        if (nestedText) walk(nestedText, resolved);
        index = end + 1;
      }
    };
    walk(cleaned, null);
    return rules;
  };
  const cssTypes = ["text/css", ""];
  const sheetType = (href) => {
    if (typeof g.__type !== "function") return "";
    const type = g.__type(href);
    if (typeof type !== "string") return "";
    return type.split(";")[0].trim().toLowerCase();
  };
  const mediaFeature = (feature) => {
    const width = Number(g.innerWidth) || 1280;
    const height = Number(g.innerHeight) || 800;
    const text = feature.trim().toLowerCase();
    const size = /^(min|max)-(width|height)\s*:\s*([\d.]+)(px|em|rem)?$/.exec(text);
    if (size) {
      const base = size[2] === "width" ? width : height;
      let limit = Number(size[3]);
      if (size[4] === "em" || size[4] === "rem") limit *= 16;
      return size[1] === "min" ? base >= limit : base <= limit;
    }
    const range = /^(width|height)\s*(>=|<=|>|<)\s*([\d.]+)(px|em|rem)?$/.exec(text);
    const reversed = /^([\d.]+)(px|em|rem)?\s*(>=|<=|>|<)\s*(width|height)$/.exec(text);
    if (range || reversed) {
      const feature = range ? range[1] : reversed[4];
      const operator = range ? range[2] : reversed[3];
      const raw = range ? range[3] : reversed[1];
      const unit = range ? range[4] : reversed[2];
      let limit = Number(raw);
      if (unit === "em" || unit === "rem") limit *= 16;
      const base = feature === "width" ? width : height;
      if (operator === ">=") return base >= limit;
      if (operator === "<=") return base <= limit;
      if (operator === ">") return base > limit;
      return base < limit;
    }
    const plain = /^([a-z-]+)\s*:\s*([a-z0-9-]+)$/.exec(text);
    if (!plain) return null;
    const [name, value] = [plain[1], plain[2]];
    if (name === "prefers-color-scheme") return value === "light";
    if (name === "hover" || name === "any-hover") return value === "hover";
    if (name === "pointer" || name === "any-pointer") return value === "fine";
    if (name === "orientation") return value === (width >= height ? "landscape" : "portrait");
    if (name === "prefers-reduced-motion") return value === "no-preference";
    return null;
  };
  const sheetMedia = (query) => {
    let text = String(query).trim().toLowerCase();
    if (text.startsWith("not ") && text.includes(" and ")) return !sheetMedia(text.slice(4).replace(/^all\s+and\s+/, ""));
    if (!text || text === "all" || text === "screen") return true;
    if (/^(only\s+)?(print|speech|aural|braille|embossed|handheld|projection|tty|tv)\b/.test(text)) return false;
    const features = text.replace(/^screen and\s*/, "").match(/\(([^)]+)\)/g) || [];
    let answer = true;
    for (const feature of features) {
      const value = mediaFeature(feature.slice(1, -1));
      if (value === null) return false;
      answer = answer && value;
    }
    return answer;
  };
  const collectSheet = (document) => {
    const rules = [];
    const importRules = (text, depth, base) => {
      const collected = [];
      const pattern = /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)|"([^"]+)"|'([^']+)')\s*[^;]*;/gi;
      let match;
      while ((match = pattern.exec(text))) {
        if (depth > 4) break;
        let href = match[1] || match[2] || match[3] || match[4] || match[5] || "";
        if (base && href && !/^[a-z]+:/i.test(href) && !href.startsWith("//")) {
          try {
            href = new URL(href, base).href;
          } catch (error) {
            href = href;
          }
        }
        let body = null;
        if (/^data:text\/css[,;]/i.test(href)) {
          const comma = href.indexOf(",");
          const payload = href.slice(comma + 1);
          try {
            body = /;base64,/i.test(href.slice(0, comma)) ? g.atob(payload) : decodeURIComponent(payload);
          } catch (error) {
            body = null;
          }
        } else {
          body = typeof g.__read === "function" ? g.__read(href) : null;
        }
        if (typeof body !== "string") {
          continue;
        }
        collected.push(...importRules(body, depth + 1, base));
        collected.push(...parseSheet(body, sheetMedia));
      }
      return collected;
    };
    for (const style of document.querySelectorAll("style")) {
      const media = style.getAttribute("media");
      if (media && !sheetMedia(media)) continue;
      const text = style.textContent || "";
      rules.push(...importRules(text, 0));
      rules.push(...parseSheet(text.replace(/@import[^;]+;/gi, ""), sheetMedia));
    }
    for (const link of document.querySelectorAll("link[rel~=stylesheet]")) {
      const href = link.getAttribute("href") || "";
      const kind = href ? sheetType(href) : "";
      if (!cssTypes.includes(kind)) continue;
      const media = link.getAttribute("media");
      if (media && !sheetMedia(media)) continue;
      const body = href ? g.__read(href) : null;
      if (body === null || body === undefined) {
        note("stylesheet " + href + " was not available");
        continue;
      }
      let absolute = href;
      try {
        absolute = new URL(href, document.baseURI || (g.location ? g.location.href : "")).href;
      } catch (error) {
        absolute = href;
      }
      rules.push(...importRules(body, 1, absolute));
      rules.push(...parseSheet(body.replace(/@import[^;]+;/gi, ""), sheetMedia));
    }
    styleCache = new WeakMap();
    return rules;
  };
  const inheritedProps = ["color", "font-size", "text-align", "font-family"];
  const colourNames = {
    black: [0, 0, 0], white: [255, 255, 255], red: [255, 0, 0], green: [0, 128, 0], lime: [0, 255, 0],
    blue: [0, 0, 255], yellow: [255, 255, 0], orange: [255, 165, 0], purple: [128, 0, 128],
    gray: [128, 128, 128], grey: [128, 128, 128], silver: [192, 192, 192], maroon: [128, 0, 0],
    olive: [128, 128, 0], aqua: [0, 255, 255], cyan: [0, 255, 255], teal: [0, 128, 128],
    navy: [0, 0, 128], fuchsia: [255, 0, 255], magenta: [255, 0, 255], transparent: [0, 0, 0, 0],
  };
  const colourProps = ["color", "background-color", "border-top-color", "border-right-color", "border-bottom-color", "border-left-color", "border-color", "outline-color", "text-decoration-color", "caret-color"];
  const normaliseColour = (raw) => {
    const text = String(raw).trim().toLowerCase();
    if (/^rgba?\(/.test(text)) {
      const inner = text.slice(text.indexOf("(") + 1, text.lastIndexOf(")"));
      const parts = inner.split(",").map((part) => part.trim());
      if (parts.length === 4 && parts[3] !== "" && !Number.isNaN(Number(parts[3]))) parts[3] = String(Number(parts[3]));
      return (parts.length === 4 ? "rgba" : "rgb") + "(" + parts.join(", ") + ")";
    }
    const hex = /^#([0-9a-f]{3,8})$/.exec(text);
    if (hex) {
      let digits = hex[1];
      if (digits.length === 3 || digits.length === 4) digits = digits.split("").map((d) => d + d).join("");
      const [r, g, b] = [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16));
      const alpha = digits.length === 8 ? parseInt(digits.slice(6, 8), 16) / 255 : null;
      return alpha === null ? "rgb(" + r + ", " + g + ", " + b + ")" : "rgba(" + r + ", " + g + ", " + b + ", " + Number(alpha.toFixed(3)) + ")";
    }
    const hsl = /^hsla?\(([^)]+)\)$/.exec(text);
    if (hsl) {
      const parts = hsl[1].split(",").map((part) => part.trim());
      const hue = Number(parts[0]);
      const sat = Number(String(parts[1]).replace("%", "")) / 100;
      const light = Number(String(parts[2]).replace("%", "")) / 100;
      const alpha = parts[3] === undefined ? 1 : Number(parts[3]);
      const c = (1 - Math.abs(2 * light - 1)) * sat;
      const hh = (((hue % 360) + 360) % 360) / 60;
      const x = c * (1 - Math.abs((hh % 2) - 1));
      const pairs = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]];
      const [r1, g1, b1] = pairs[Math.floor(hh) % 6];
      const m = light - c / 2;
      const r = Math.round((r1 + m) * 255);
      const g2 = Math.round((g1 + m) * 255);
      const b2 = Math.round((b1 + m) * 255);
      const alphaText = Number(alpha) === 0 ? "0" : String(Number(alpha)).replace(/^0\./, "0.");
      return alpha >= 1 ? "rgb(" + r + ", " + g2 + ", " + b2 + ")" : "rgba(" + r + ", " + g2 + ", " + b2 + ", " + alphaText + ")";
    }
    if (colourNames[text]) {
      const [r, g, b, a] = colourNames[text];
      return a === undefined ? "rgb(" + r + ", " + g + ", " + b + ")" : "rgba(" + r + ", " + g + ", " + b + ", " + String(Number(a)) + ")";
    }
    return raw;
  };
  const serializeContent = (element, raw) => {
    const filled = String(raw).replace(/attr\(\s*([A-Za-z0-9_:.-]+)\s*(?:,\s*([^)]*))?\)/g, (_whole, name, fallback) => {
      const value = element.getAttribute(name);
      const text = value !== null ? value : (fallback === undefined ? "" : fallback.trim());
      return '"' + String(text).replace(/"/g, '\\"') + '"';
    });
    const tokens = [];
    const pattern = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([a-z-]+\([^)]*\))/gi;
    let match;
    while ((match = pattern.exec(filled))) {
      if (match[1] !== undefined) tokens.push({ kind: "str", value: match[1] });
      else if (match[2] !== undefined) tokens.push({ kind: "str", value: match[2] });
      else tokens.push({ kind: "fn", value: match[3] });
    }
    if (!tokens.length) return String(raw);
    if (!tokens.some((token) => token.kind === "fn")) return '"' + tokens.map((token) => token.value).join("") + '"';
    return tokens.map((token) => (token.kind === "str" ? '"' + token.value + '"' : token.value)).join(" ");
  };
  const ruleKey = (selector) => {
    let last = String(selector).trim();
    const cut = Math.max(last.lastIndexOf(" "), last.lastIndexOf(">"), last.lastIndexOf("+"), last.lastIndexOf("~"));
    if (cut >= 0) last = last.slice(cut + 1).trim();
    const bare = last.replace(/::?[a-z-]+(\([^)]*\))?/gi, "").replace(/\[[^\]]*\]/g, "");
    const key = {};
    const tag = /^[a-z][a-z0-9-]*/i.exec(bare);
    if (tag) key.keyTag = tag[0].toLowerCase();
    const id = /#([A-Za-z0-9_-]+)/.exec(bare);
    if (id) key.keyId = id[1];
    const cls = /\.([A-Za-z0-9_-]+)/.exec(bare);
    if (cls) key.keyClass = cls[1];
    return key;
  };
  const pseudoStyle = (element, rules, pseudo) => {
    const name = pseudo.startsWith("::") ? pseudo : "::" + pseudo;
    const own = {};
    for (const rule of rules) {
      const at = rule.selector.indexOf("::");
      if (at < 0) continue;
      if (rule.selector.slice(at).trim().toLowerCase() !== name) continue;
      const head = rule.selector.slice(0, at).trim() || "*";
      if (matchesSimple(element, head) !== true) continue;
      for (const [prop, value] of Object.entries(rule.body)) {
        if (prop.startsWith("!")) continue;
        try {
          own[prop] = withVars(value);
        } catch (error) {
          // undefined custom property: declaration invalid
        }
      }
    }
    const computed = Object.assign({}, defaults, { content: "normal" });
    const base = styleOf(element, rules);
    for (const prop of inheritedProps) if (base[prop] !== undefined) computed[prop] = base[prop];
    Object.assign(computed, own);
    if (typeof computed.content === "string") computed.content = serializeContent(element, computed.content);
    return computed;
  };
  const styleOf = (element, rules) => {
    const cached = styleCache.get(element);
    if (cached) return cached;
    const own = {};
    const fastTag = element.tagName ? element.tagName.toLowerCase() : "";
    const fastId = element.id || "";
    const fastClasses = element.classList || null;
    const mayMatch = (rule) => {
      if (rule.keyTag && rule.keyTag !== fastTag) return false;
      if (rule.keyId && rule.keyId !== fastId) return false;
      if (rule.keyClass && !(fastClasses && fastClasses.contains(rule.keyClass))) return false;
      return true;
    };
    for (const rule of rules) {
      if (rule.selector.includes("::")) continue;
      if (!mayMatch(rule)) continue;
      if (matchesSimple(element, rule.selector) !== true) continue;
      for (const [name, value] of Object.entries(rule.body)) {
        if (name.startsWith("!")) continue;
        try {
          own[name] = withVars(value);
        } catch (error) {
          // an undefined custom property makes the declaration invalid, as in a browser
        }
      }
    }
    const inline = element.getAttribute("style");
    if (inline) Object.assign(own, declarations(inline));
    for (const rule of rules) {
      if (rule.selector.includes("::")) continue;
      if (!mayMatch(rule)) continue;
      if (matchesSimple(element, rule.selector) !== true) continue;
      for (const [name, value] of Object.entries(rule.body)) {
        if (!name.startsWith("!")) continue;
        try {
          own[name.slice(1)] = withVars(value);
        } catch (error) {
          // undefined custom property: declaration invalid
        }
      }
    }
    const computed = Object.assign({}, defaults);
    computed.display = inlineTags.has(element.tagName.toLowerCase()) ? "inline" : "block";
    if (element.tagName && /^(pre|textarea|listing|xmp|plaintext)$/i.test(element.tagName)) computed["white-space"] = "pre";
    if (element.tagName) {
      const tag = element.tagName.toLowerCase();
      const parentSize = Number.parseFloat(computed["font-size"]) || 16;
      if (tag === "bdo") computed["unicode-bidi"] = "isolate-override";
      if (tag === "dd") computed["margin-left"] = "40px";
      if (tag === "sub") computed["vertical-align"] = "sub";
      if (tag === "sup") computed["vertical-align"] = "super";
    }
    const parent = element.parentElement;
    if (parent && parent.tagName) {
      const up = styleOf(parent, rules);
      for (const name of inheritedProps) {
        if (name === "font-size" && rawFontSize.get(parent)) { computed[name] = rawFontSize.get(parent) + "px"; continue; }
        if (up[name] !== undefined) computed[name] = up[name];
      }
    }
    for (const [name, value] of Object.entries(own)) {
      const keyword = String(value).toLowerCase();
      if (keyword === "inherit" || (keyword === "unset" && inheritedProps.includes(name))) {
        const raw = name === "font-size" && parent && rawFontSize.get(parent);
        if (raw) own[name] = raw + "px";
        else if (computed[name] === undefined) delete own[name];
        else own[name] = computed[name];
      } else if (keyword === "initial" || keyword === "unset") {
        own[name] = defaults[name] !== undefined ? defaults[name] : "initial";
      }
    }
    const inheritedFontSize = (parent && rawFontSize.get(parent)) || Number.parseFloat(computed["font-size"]) || 16;
    if (element.tagName) {
      const bare = element.tagName.toLowerCase();
      const heavy = /^h[1-6]$/.test(bare) || bare === "th" || bare === "b" || bare === "strong" || bare === "dt";
      if (heavy && own["font-weight"] === undefined) computed["font-weight"] = "700";
      const headingSizes = { h1: "2em", h2: "1.5em", h3: "1.17em", h4: "1em", h5: "0.83em", h6: "0.67em" };
      if (headingSizes[bare] && own["font-size"] === undefined) {
        computed["font-size"] = Number((inheritedFontSize * parseFloat(headingSizes[bare])).toFixed(6)) + "px";
      }
      if (bare === "a" && element.hasAttribute("href") && own["text-decoration-line"] === undefined && own["text-decoration"] === undefined) {
        computed["text-decoration-line"] = "underline";
      }
    }
    Object.assign(computed, own);
    if (element.tagName && own["font-size"] === undefined) {
      const tag = element.tagName.toLowerCase();
      if (tag === "rt") computed["font-size"] = inheritedFontSize / 2 + "px";
      if (tag === "sub" || tag === "sup") computed["font-size"] = Number(((inheritedFontSize * 5) / 6).toFixed(6)) + "px";
    }
    const emBase = Number.parseFloat(computed["font-size"]) || 16;
    const rootSize = () => {
      const root = g.document && g.document.documentElement;
      if (!root || root === element) return 16;
      const raw = rawFontSize.get(root);
      const size = raw || Number.parseFloat(styleOf(root, rules)["font-size"]);
      return Number.isFinite(size) ? size : 16;
    };
    const viewWidth = Number(g.innerWidth) || 1280;
    const viewHeight = Number(g.innerHeight) || 800;
    for (const [name, value] of Object.entries(computed)) {
      const text = String(value);
      const em = /^([\d.]+)em$/.exec(text);
      if (em) computed[name] = Number(em[1]) * (name === "font-size" ? inheritedFontSize : emBase) + "px";
      const rem = /^([\d.]+)rem$/.exec(text);
      if (rem) computed[name] = Number(rem[1]) * rootSize() + "px";
      const vw = /^([\d.]+)vw$/.exec(text);
      if (vw) computed[name] = (Number(vw[1]) * viewWidth) / 100 + "px";
      const vh = /^([\d.]+)vh$/.exec(text);
      if (vh) computed[name] = (Number(vh[1]) * viewHeight) / 100 + "px";
      const vmin = /^([\d.]+)vmin$/.exec(text);
      if (vmin) computed[name] = (Number(vmin[1]) * Math.min(viewWidth, viewHeight)) / 100 + "px";
      const pt = /^([\d.]+)pt$/.exec(text);
      if (pt) computed[name] = Number(((Number(pt[1]) * 4) / 3).toFixed(6)) + "px";
      const vmax = /^([\d.]+)vmax$/.exec(text);
      if (vmax) computed[name] = (Number(vmax[1]) * Math.max(viewWidth, viewHeight)) / 100 + "px";
      if (name === "font-size") {
        const percent = /^([\d.]+)%$/.exec(text);
        if (percent) computed[name] = Number(((Number(percent[1]) * inheritedFontSize) / 100).toFixed(6)) + "px";
      }
    }
    for (const name of colourProps) {
      if (typeof computed[name] === "string") computed[name] = normaliseColour(computed[name]);
    }
    rawFontSize.set(element, Number.parseFloat(computed["font-size"]) || 16);
    for (const name of Object.keys(computed)) {
      const value = computed[name];
      if (typeof value !== "string" || !/^-?[0-9.]+px$/.test(value)) continue;
      const number = Number(value.slice(0, -2));
      if (!Number.isFinite(number) || Number.isInteger(number)) continue;
      const places = Math.max(0, 5 - Math.floor(Math.log10(Math.abs(number))));
      computed[name] = Number(number.toFixed(Math.min(20, places))) + "px";
    }
    styleCache.set(element, computed);
    return computed;
  };
  const contentWidth = (element, rules) => {
    let width = 1280;
    for (let node = element; node && node.tagName; node = node.parentElement) {
      const style = styleOf(node, rules);
      const own = px(style.width);
      const padding = (px(style["padding-left"]) || 0) + (px(style["padding-right"]) || 0);
      const border = 2 * (px(style["border-top-width"]) || px(style["border-width"]) || 0);
      if (own !== null) return own;
      if (node !== element && style.display !== "inline") width = width - padding - border;
    }
    return null;
  };
  const boxSize = (element, rules) => {
    const style = styleOf(element, rules);
    let width = px(style.width);
    const height = px(style.height);
    const percent = /^(\d+(?:\.\d+)?)%$/.exec(String(style.width || ""));
    if (width === null && percent) {
      const base = contentWidth(element.parentElement || element, rules);
      if (base !== null) width = (base * Number(percent[1])) / 100;
    }
    const clamp = (value, low, high) => {
      let out = value;
      if (low !== null && out < low) out = low;
      if (high !== null && out > high) out = high;
      return out;
    };
    if (width !== null) width = clamp(width, px(style["min-width"]), px(style["max-width"]));
    if (width !== null && style["box-sizing"] === "border-box") {
      width = width - (px(style["padding-left"]) || 0) - (px(style["padding-right"]) || 0) - 2 * (px(style["border-top-width"]) || px(style["border-width"]) || 0);
    }
    if (width === null && style.width && style.width !== "auto") {
      throw new Error("width " + style.width + " needs unit conversion this engine does not do");
    }
    if (width === null && style.display !== "inline" && style.display !== "inline-block" && style.display !== "none") {
      const inherited = contentWidth(element.parentElement || element, rules);
      width = inherited === null ? null : Math.max(0, inherited - ((px(style["padding-left"]) || 0) + (px(style["padding-right"]) || 0) + 2 * (px(style["border-width"]) || 0)));
    }
    const padding = ["padding-left", "padding-right", "padding-top", "padding-bottom"].map((name) => px(style[name]) || 0);
    const border = px(style["border-top-width"]) || px(style["border-width"]) || 0;
    return { style, width, height, padding, border };
  };
    const unsupported = (what) => {
      const message = what + " needs layout, which this engine does not have";
      note(message);
      throw new Error(message);
    };
    const layout = ["offsetTop", "offsetLeft", "outerText"];
    for (const name of layout) {
      const descriptor = { configurable: true, get: () => unsupported(name), set: () => unsupported(name) };
      Object.defineProperty(g.Element.prototype, name, descriptor);
      if (g.HTMLElement) Object.defineProperty(g.HTMLElement.prototype, name, descriptor);
    }
    for (const name of ["getBoundingClientRect", "getClientRects", "scrollIntoView"]) {
      g.Element.prototype[name] = () => unsupported(name);
    }

    elementValues = {};
    const collected = collectSheet(document);
    customs = {};
    for (const rule of collected) {
      if (!rootSelector(rule.selector)) continue;
      for (const [name, value] of Object.entries(rule.body)) if (name.startsWith("--")) customs[name] = value;
    }
    const statefulSheet = collected.some((rule) => /:(focus|focus-visible|focus-within|hover|active|visited|target)\b/.test(rule.selector));
    const rules = collected
      .map((rule, index) => ({ rule, index, score: specificity(rule.selector) }))
      .sort((a, b) => a.score - b.score || a.index - b.index)
      .map((entry) => Object.assign(entry.rule, ruleKey(entry.rule.selector)));
    styleCache = new WeakMap();
    const sizeGetter = (name) => {
      const descriptor = {
        configurable: true,
        get() {
          const box = boxSize(this, rules);
          const horizontal = box.padding[0] + box.padding[1];
          const vertical = box.padding[2] + box.padding[3];
          if (name === "scrollWidth" || name === "scrollHeight") return unsupported(name);
          if (name === "offsetWidth" || name === "clientWidth") {
            if (box.width === null) return unsupported(name);
            return box.width + horizontal + (name === "clientWidth" || name === "scrollWidth" ? 0 : 2 * box.border);
          }
          if (box.height === null) return unsupported(name);
          return box.height + vertical + (name === "clientHeight" || name === "scrollHeight" ? 0 : 2 * box.border);
        },
        set() {
          unsupported(name);
        },
      };
      return descriptor;
    };
    for (const name of ["offsetWidth", "offsetHeight", "clientWidth", "clientHeight", "scrollWidth", "scrollHeight"]) {
      Object.defineProperty(g.Element.prototype, name, sizeGetter(name));
      if (g.HTMLElement) Object.defineProperty(g.HTMLElement.prototype, name, sizeGetter(name));
    }
    Object.defineProperty(g.Element.prototype, "innerText", {
      configurable: true,
      get() {
        const parts = [];
        const walk = (node) => {
          if (node.nodeType === 3) {
            const text = String(node.textContent).replace(/\s+/g, " ");
            if (text.trim()) parts.push(text.trim());
            return;
          }
          if (node.nodeType !== 1) return;
          const style = styleOf(node, rules);
          if (style.display === "none" || style.visibility === "hidden") return;
          const block = style.display !== "inline" && style.display !== "inline-block";
          if (block && parts.length) parts.push("\n");
          for (const child of node.childNodes) walk(child);
          if (block && parts.length) parts.push("\n");
        };
        for (const child of this.childNodes) walk(child);
        return parts.join("").replace(/\n+/g, "\n").trim();
      },
      set(text) {
        this.textContent = String(text);
      },
    });
    fixed("getComputedStyle", (element, pseudo) => {
      const style = pseudo === undefined || pseudo === null || pseudo === "" ? styleOf(element, rules) : pseudoStyle(element, rules, String(pseudo));
      const used = (side) => {
        if (side === "width" && (style["min-width"] || style["max-width"])) {
          const box = boxSize(element, rules);
          if (box.width !== null) return box.width + "px";
        }
        const percent = /^(\d+(?:\.\d+)?)%$/.exec(String(style[side] || ""));
        if (percent && side === "width") {
          const base = contentWidth(element.parentElement || element, rules);
          if (base !== null) return (base * Number(percent[1])) / 100 + "px";
        }
        if (style[side] !== "auto") return style[side];
        const box = boxSize(element, rules);
        const size = side === "width" ? box.width : box.height;
        if (size === null) {
          note("computed style " + side);
          return "";
        }
        return size + "px";
      };
      const answer = {
        getPropertyValue(name) {
          const key = String(name).toLowerCase();
          if (!known.has(key)) {
            note("computed style " + key);
            return "";
          }
          return style[key] || "";
        },
      };
      for (const [key, value] of Object.entries(style)) {
        const read = () => {
          if (key === "transform" && value !== "none") throw new Error("a computed transform needs matrix maths this engine does not do");
          return key === "width" || key === "height" ? used(key) : value;
        };
        Object.defineProperty(answer, key, { enumerable: true, get: read });
        Object.defineProperty(answer, key.replace(/-([a-z])/g, (_, c) => c.toUpperCase()), { enumerable: true, get: read });
      }
      return new Proxy(answer, {
        get(target, property, receiver) {
          if (typeof property !== "string" || property in target) return Reflect.get(target, property, receiver);
          if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(property)) return Reflect.get(target, property, receiver);
          const kebab = property.replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase());
          if (kebab in target) return Reflect.get(target, kebab, receiver);
          if (kebab === "background-color") return "rgba(0, 0, 0, 0)";
          note("computed style " + property);
          throw new Error("computed style " + property + " is not a property this engine models");
        },
      });
    });

    fixed("matchMedia", (query) => {
      const raw = String(query).trim().toLowerCase();
      const parts = raw.replace(/^screen and\s*/, "").match(/\(([^)]+)\)/g) || [];
      for (const part of parts) {
        if (mediaFeature(part.slice(1, -1)) === null) {
          note("media feature " + part + " is not one this engine can judge");
          throw new Error("media feature " + part + " is not one this engine can judge");
        }
      }
      const listeners = [];
      return {
      matches: media(query),
      media: String(query),
      addEventListener: (name, fn) => name === "change" && listeners.push(fn),
      removeEventListener: () => {},
      addListener: (fn) => listeners.push(fn),
      removeListener: () => {},
      dispatchEvent: () => true,
      onchange: null,
      };
    });

  const media = (query) => {
    const text = String(query).trim();
    const test = (feature, value) => {
      const match = /^(min|max)-(width|height)$/.exec(feature);
      if (!match) return null;
      const size = match[2] === "width" ? 1280 : 720;
      const wanted = parseFloat(value);
      if (Number.isNaN(wanted)) return null;
      return match[1] === "min" ? size >= wanted : size <= wanted;
    };
    const parts = text.split(/\s+and\s+/);
    let matches = true;
    for (const part of parts) {
      const body = part.replace(/^\(/, "").replace(/\)$/, "").trim();
      const [feature, value] = body.split(":").map((piece) => (piece || "").trim());
      const answer = test(feature, value);
      if (answer === null) {
        note("matchMedia " + text);
        matches = false;
        break;
      }
      matches = matches && answer;
    }
    return matches;
  };

    const live = (read) => {
      const target = {};
      return new Proxy(target, {
        get(_, key) {
          const now = read();
          if (key === "length") return now.length;
          if (key === "item") return (i) => now[i] || null;
          if (key === Symbol.iterator) return now[Symbol.iterator].bind(now);
          if (typeof key === "string" && /^\d+$/.test(key)) return now[Number(key)];
          const value = now[key];
          return typeof value === "function" ? value.bind(now) : value;
        },
        has(_, key) {
          const now = read();
          if (key === "length") return true;
          if (typeof key === "string" && /^\d+$/.test(key)) return Number(key) < now.length;
          return key in now;
        },
      });
    };
    for (const owner of [g.Element.prototype, Object.getPrototypeOf(document)]) {
      owner.getElementsByClassName = function (names) {
        const query = String(names).trim().split(/\s+/).map((n) => "." + n).join("");
        return live(() => Array.from(this.querySelectorAll(query)));
      };
      owner.getElementsByTagName = function (tag) {
        return live(() => Array.from(this.querySelectorAll(String(tag))));
      };
    }
    const formProto = g.Element.prototype;
    {
      Object.defineProperty(formProto, "elements", {
        configurable: true,
        get() {
          if (!this.tagName || this.tagName.toUpperCase() !== "FORM") return undefined;
          return Array.from(this.querySelectorAll("input, select, textarea, button"));
        },
      });
    }
    let opened = false;
    fixed("__opened", () => opened);
    const write = function (markup) {
      const text = String(markup);
      if (!document.body) {
        note("document.write before the body exists");
        return;
      }
      const holder = document.createElement("div");
      holder.innerHTML = text;
      while (holder.firstChild) document.body.appendChild(holder.firstChild);
    };
    document.write = write;
    document.writeln = (markup) => write(String(markup) + "\n");
    document.open = () => {
      opened = true;
      note("document.open replaces the document");
      return document;
    };
    document.close = () => {};
    document.implementation = {
      createHTMLDocument: () => g.__parseHTML("<!doctype html><html><head><title></title></head><body></body></html>").document,
      hasFeature: () => true,
    };
    const value = (kind, pick) => {
      const proto = kind && kind.prototype;
      if (!proto) return;
      Object.defineProperty(proto, "value", {
        configurable: true,
        get() {
          return pick.call(this);
        },
        set(text) {
          this.setAttribute("value", String(text));
        },
      });
    };
    const options = (select) => Array.from(select.querySelectorAll("option"));
    value(g.HTMLSelectElement, function () {
      const chosen = options(this).find((o) => o.hasAttribute("selected"));
      if (!chosen) return "";
      const raw = chosen.getAttribute("value");
      return raw !== null ? raw : chosen.textContent || "";
    });
    value(g.HTMLInputElement, function () {
      return this.getAttribute("value") ?? "";
    });
    if (g.HTMLSelectElement) {
      Object.defineProperty(g.HTMLSelectElement.prototype, "selectedIndex", {
        configurable: true,
        get() {
          return options(this).findIndex((o) => o.hasAttribute("selected"));
        },
      });
      Object.defineProperty(g.HTMLSelectElement.prototype, "options", { configurable: true, get() { return options(this); } });
      Object.defineProperty(g.HTMLSelectElement.prototype, "multiple", {
        configurable: true,
        get() {
          return this.hasAttribute("multiple");
        },
        set(on) {
          if (on) this.setAttribute("multiple", "");
          else this.removeAttribute("multiple");
        },
      });
      Object.defineProperty(g.HTMLSelectElement.prototype, "size", {
        configurable: true,
        get() {
          const raw = this.getAttribute("size");
          const size = raw === null ? 0 : Number(raw) || 0;
          if (size > 0) return size;
          return this.hasAttribute("multiple") ? 4 : 1;
        },
        set(value) {
          this.setAttribute("size", String(value));
        },
      });
    }
    if (g.HTMLInputElement) {
      const checked = Object.getOwnPropertyDescriptor(g.HTMLInputElement.prototype, "checked");
      Object.defineProperty(g.HTMLInputElement.prototype, "checked", {
        configurable: true,
        get() {
          return this.hasAttribute("checked");
        },
        set(on) {
          if (on) this.setAttribute("checked", "");
          else this.removeAttribute("checked");
        },
      });
      if (!checked) void 0;
    }
    if (g.HTMLTableCellElement) {
      const span = (name) => ({
        configurable: true,
        get() {
          const value = parseInt(this.getAttribute(name), 10);
          return Number.isFinite(value) && value > 0 ? value : 1;
        },
        set(value) {
          this.setAttribute(name, String(value));
        },
      });
      Object.defineProperty(g.HTMLTableCellElement.prototype, "colSpan", span("colspan"));
      Object.defineProperty(g.HTMLTableCellElement.prototype, "rowSpan", span("rowspan"));
    }
    if (g.HTMLAnchorElement) {
      Object.defineProperty(g.HTMLAnchorElement.prototype, "href", {
        configurable: true,
        get() {
          const raw = this.getAttribute("href") || "";
          if (/^[a-z]+:/i.test(raw)) return raw;
          return origin + (raw.startsWith("/") ? raw : "/" + raw);
        },
        set(text) {
          this.setAttribute("href", String(text));
        },
      });
    }


    class FormData {
      constructor(form) {
        this.entries = [];
        if (!form) return;
        for (const field of form.querySelectorAll("input, select, textarea")) {
          const name = field.getAttribute("name");
          if (!name || field.hasAttribute("disabled")) continue;
          const kind = (field.getAttribute("type") || "").toLowerCase();
          if ((kind === "checkbox" || kind === "radio") && !field.hasAttribute("checked")) continue;
          this.entries.push([name, field.getAttribute("value") === null ? "" : field.getAttribute("value")]);
        }
      }
      get(name) {
        const hit = this.entries.find(([key]) => key === name);
        return hit ? hit[1] : null;
      }
      has(name) {
        return this.entries.some(([key]) => key === name);
      }
      append(name, value) {
        this.entries.push([String(name), String(value)]);
      }
      set(name, value) {
        this.entries = this.entries.filter(([key]) => key !== name);
        this.append(name, value);
      }
      forEach(fn) {
        for (const [key, value] of this.entries) fn(value, key, this);
      }
      *[Symbol.iterator]() {
        yield* this.entries;
      }
    }
    fixed("FormData", FormData);

    const base64chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    fixed("btoa", (input) => {
      const text = String(input);
      let out = "";
      for (let index = 0; index < text.length; index += 3) {
        const a = text.charCodeAt(index) & 255;
        const b = index + 1 < text.length ? text.charCodeAt(index + 1) & 255 : NaN;
        const c = index + 2 < text.length ? text.charCodeAt(index + 2) & 255 : NaN;
        const trio = (a << 16) | ((Number.isNaN(b) ? 0 : b) << 8) | (Number.isNaN(c) ? 0 : c);
        out += base64chars[(trio >> 18) & 63] + base64chars[(trio >> 12) & 63];
        out += Number.isNaN(b) ? "=" : base64chars[(trio >> 6) & 63];
        out += Number.isNaN(c) ? "=" : base64chars[trio & 63];
      }
      return out;
    });
    fixed("atob", (input) => {
      const text = String(input).replace(/[^A-Za-z0-9+/=]/g, "");
      let out = "";
      for (let index = 0; index < text.length; index += 4) {
        const chunk = [0, 1, 2, 3].map((offset) => base64chars.indexOf(text[index + offset] || "="));
        const trio = (chunk[0] << 18) | (chunk[1] << 12) | ((chunk[2] < 0 ? 0 : chunk[2]) << 6) | (chunk[3] < 0 ? 0 : chunk[3]);
        out += String.fromCharCode((trio >> 16) & 255);
        if (text[index + 2] !== "=" && text[index + 2] !== undefined) out += String.fromCharCode((trio >> 8) & 255);
        if (text[index + 3] !== "=" && text[index + 3] !== undefined) out += String.fromCharCode(trio & 255);
      }
      return out;
    });
    class TextEncoder {
      get encoding() {
        return "utf-8";
      }
      encode(input) {
        const text = String(input === undefined ? "" : input);
        const bytes = [];
        for (const character of text) {
          const point = character.codePointAt(0);
          if (point < 0x80) bytes.push(point);
          else if (point < 0x800) bytes.push(0xc0 | (point >> 6), 0x80 | (point & 63));
          else if (point < 0x10000) bytes.push(0xe0 | (point >> 12), 0x80 | ((point >> 6) & 63), 0x80 | (point & 63));
          else bytes.push(0xf0 | (point >> 18), 0x80 | ((point >> 12) & 63), 0x80 | ((point >> 6) & 63), 0x80 | (point & 63));
        }
        return Uint8Array.from(bytes);
      }
    }
    class TextDecoder {
      get encoding() {
        return "utf-8";
      }
      decode(input) {
        const bytes = input ? Array.from(input) : [];
        let out = "";
        for (let index = 0; index < bytes.length; ) {
          const byte = bytes[index];
          let point = 0;
          let width = 1;
          if (byte < 0x80) point = byte;
          else if ((byte & 0xe0) === 0xc0) { point = byte & 31; width = 2; }
          else if ((byte & 0xf0) === 0xe0) { point = byte & 15; width = 3; }
          else { point = byte & 7; width = 4; }
          for (let offset = 1; offset < width; offset += 1) point = (point << 6) | (bytes[index + offset] & 63);
          out += String.fromCodePoint(point);
          index += width;
        }
        return out;
      }
    }
    fixed("TextEncoder", TextEncoder);
    fixed("TextDecoder", TextDecoder);
    const clone = (value, seen = new Map()) => {
      if (value === null || typeof value !== "object") return value;
      if (seen.has(value)) return seen.get(value);
      if (value instanceof RealDate) return new g.Date(value.getTime());
      if (Array.isArray(value)) {
        const copy = [];
        seen.set(value, copy);
        for (const item of value) copy.push(clone(item, seen));
        return copy;
      }
      if (value instanceof Map) {
        const copy = new Map();
        seen.set(value, copy);
        for (const [key, item] of value) copy.set(clone(key, seen), clone(item, seen));
        return copy;
      }
      if (value instanceof Set) {
        const copy = new Set();
        seen.set(value, copy);
        for (const item of value) copy.add(clone(item, seen));
        return copy;
      }
      const copy = {};
      seen.set(value, copy);
      for (const [key, item] of Object.entries(value)) copy[key] = clone(item, seen);
      return copy;
    };
    fixed("structuredClone", (value) => clone(value));
    const selections = [];
    fixed("getSelection", () => ({
      get rangeCount() {
        return selections.length;
      },
      removeAllRanges() {
        selections.length = 0;
      },
      addRange(range) {
        selections.push(range);
      },
      getRangeAt(index) {
        return selections[index];
      },
      toString() {
        const text = selections
          .map((range) => {
            const text = typeof range.toString === "function" ? range.toString() : "";
            if (text && text !== "[object Object]") return text;
            const node = range.startContainer;
            if (!node || !node.textContent) return "";
            return node.textContent.slice(range.startOffset || 0, range.endOffset === undefined ? undefined : range.endOffset);
          })
          .join("");
        if (selections.length && !text) throw new Error("selection text needs range support this engine does not have");
        return text;
      },
    }));

    const controlsOf = (form) => Array.from(form.querySelectorAll("input, select, textarea, button"));
    const collectionOf = (items) => {
      const list = items.slice();
      list.namedItem = (name) => list.find((node) => node.getAttribute("name") === name || node.id === name) || null;
      for (const node of list) {
        for (const key of [node.getAttribute("name"), node.id]) {
          if (!key || key in list) continue;
          Object.defineProperty(list, key, { configurable: true, enumerable: false, value: node });
        }
      }
      return list;
    };
    const formElementProto = (() => {
      try {
        return Object.getPrototypeOf(document.createElement("form"));
      } catch (error) {
        return null;
      }
    })();
    if (formElementProto) {
      Object.defineProperty(formElementProto, "method", {
        configurable: true,
        get() {
          const value = (this.getAttribute("method") || "get").toLowerCase();
          return value === "post" || value === "dialog" ? value : "get";
        },
        set(value) {
          this.setAttribute("method", String(value));
        },
      });
      Object.defineProperty(formElementProto, "enctype", {
        configurable: true,
        get() {
          const value = (this.getAttribute("enctype") || "application/x-www-form-urlencoded").toLowerCase();
          return ["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"].includes(value) ? value : "application/x-www-form-urlencoded";
        },
        set(value) {
          this.setAttribute("enctype", String(value));
        },
      });
      Object.defineProperty(formElementProto, "action", {
        configurable: true,
        get() {
          const raw = this.getAttribute("action");
          const base = (g.location && g.location.href) || "";
          if (raw === null || raw === "") return base;
          try {
            return new URL(raw, base).href;
          } catch (error) {
            return raw;
          }
        },
        set(value) {
          this.setAttribute("action", String(value));
        },
      });
      Object.defineProperty(formElementProto, "noValidate", {
        configurable: true,
        get() {
          return this.hasAttribute("novalidate");
        },
        set(on) {
          if (on) this.setAttribute("novalidate", "");
          else this.removeAttribute("novalidate");
        },
      });
      Object.defineProperty(formElementProto, "elements", {
        configurable: true,
        get() {
          return collectionOf(controlsOf(this));
        },
      });
    }
    const imageProto = (() => {
      try {
        return Object.getPrototypeOf(document.createElement("img"));
      } catch (error) {
        return null;
      }
    })();
    if (imageProto) {
      for (const side of ["width", "height"]) {
        Object.defineProperty(imageProto, side, {
          configurable: true,
          get() {
            const style = styleOf(this, rules);
            const box = boxSize(this, rules);
            const size = side === "width" ? box.width : box.height;
            if (size !== null && style[side] !== "auto") return Math.round(size);
            const attribute = this.getAttribute(side);
            return attribute === null ? 0 : Number(attribute);
          },
          set(value) {
            this.setAttribute(side, String(value));
          },
        });
      }
    }
    const fieldsetProto = (() => {
      try {
        return Object.getPrototypeOf(document.createElement("fieldset"));
      } catch (error) {
        return null;
      }
    })();
    if (fieldsetProto && !("disabled" in fieldsetProto)) {
      Object.defineProperty(fieldsetProto, "disabled", {
        configurable: true,
        get() {
          return this.hasAttribute("disabled");
        },
        set(on) {
          if (on) this.setAttribute("disabled", "");
          else this.removeAttribute("disabled");
        },
      });
    }
    const documentProto = Object.getPrototypeOf(Object.getPrototypeOf(document)) || Object.getPrototypeOf(document);
    if (documentProto && !("forms" in documentProto)) {
      Object.defineProperty(documentProto, "forms", {
        configurable: true,
        get() {
          return collectionOf(Array.from(document.querySelectorAll("form")));
        },
      });
    }
    if (!("open" in g.Element.prototype)) {
      Object.defineProperty(g.Element.prototype, "open", {
        configurable: true,
        get() {
          if (this.tagName !== "DETAILS" && this.tagName !== "DIALOG") return undefined;
          return this.hasAttribute("open");
        },
        set(on) {
          if (on) this.setAttribute("open", "");
          else this.removeAttribute("open");
        },
      });
    }
    const tokenProto = (() => {
      try {
        return Object.getPrototypeOf(document.documentElement.classList);
      } catch (error) {
        return null;
      }
    })();
    if (tokenProto && typeof tokenProto.replace === "function") {
      const replaceToken = tokenProto.replace;
      tokenProto.replace = function (oldToken, newToken) {
        const list = Array.from(this);
        const at = list.indexOf(oldToken);
        if (at < 0) return false;
        if (list.includes(newToken)) {
          return replaceToken.call(this, oldToken, newToken);
        }
        const next = list.slice();
        next[at] = newToken;
        for (const token of list) this.remove(token);
        for (const token of next) this.add(token);
        return true;
      };
    }
    const optionSelected = (option) => option.hasAttribute("selected") || option.selected === true;
    if (g.HTMLSelectElement) {
      Object.defineProperty(g.HTMLSelectElement.prototype, "selectedOptions", {
        configurable: true,
        get() {
          return Array.from(this.querySelectorAll("option")).filter(optionSelected);
        },
      });
      Object.defineProperty(g.HTMLSelectElement.prototype, "value", {
        configurable: true,
        get() {
          const picked = Array.from(this.querySelectorAll("option")).filter(optionSelected);
          if (!picked.length) return "";
          const raw = picked[0].getAttribute("value");
          return raw !== null ? raw : picked[0].textContent || "";
        },
      });
    }
    if (g.HTMLTextAreaElement) {
      Object.defineProperty(g.HTMLTextAreaElement.prototype, "value", {
        configurable: true,
        get() {
          return this.textContent || "";
        },
        set(text) {
          this.textContent = String(text);
        },
      });
    }
    if (g.HTMLInputElement) {
      const flag = (name) => ({
        configurable: true,
        get() {
          return this.hasAttribute(name);
        },
        set(on) {
          if (on) this.setAttribute(name, "");
          else this.removeAttribute(name);
        },
      });
      Object.defineProperty(g.HTMLInputElement.prototype, "checked", flag("checked"));
      const sanitise = (element, text) => {
        const kind = (element.getAttribute("type") || "").toLowerCase();
        if (kind === "number") {
          const raw = String(text);
          if (raw === "") return "";
          return /^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(raw) ? raw : "";
        }
        if (kind === "date" || kind === "month" || kind === "week" || kind === "time" || kind === "datetime-local") {
          const raw = String(text);
          if (raw === "") return "";
          const shapes = {
            date: /^\d{4}-\d{2}-\d{2}$/,
            month: /^\d{4}-\d{2}$/,
            week: /^\d{4}-W\d{2}$/,
            time: /^\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/,
            "datetime-local": /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/,
          };
          if (!shapes[kind].test(raw)) return "";
          if (kind === "date" || kind === "datetime-local") {
            const [y, m, d] = raw.slice(0, 10).split("-").map(Number);
            const when = new RealDate(Date.UTC(y, m - 1, d));
            if (when.getUTCFullYear() !== y || when.getUTCMonth() !== m - 1 || when.getUTCDate() !== d) return "";
          }
          if (kind === "time" || kind === "datetime-local") {
            const clock = raw.includes("T") ? raw.split("T")[1] : raw;
            const [hh, mm] = clock.split(":").map(Number);
            if (hh > 23 || mm > 59) return "";
          }
          return raw;
        }
        if (kind === "range") {
          const min = element.getAttribute("min") === null ? 0 : Number(element.getAttribute("min"));
          const max = element.getAttribute("max") === null ? 100 : Number(element.getAttribute("max"));
          const step = Number(element.getAttribute("step")) > 0 ? Number(element.getAttribute("step")) : 1;
          const number = Number(text);
          if (!Number.isFinite(number)) return String(min);
          const snapped = min + Math.round((number - min) / step) * step;
          const clamped = Math.min(max, Math.max(min, snapped));
          return String(clamped);
        }
        return String(text);
      };
      Object.defineProperty(g.HTMLInputElement.prototype, "value", {
        configurable: true,
        get() {
          const value = this.__typed !== undefined ? this.__typed : this.getAttribute("value");
          const kind = (this.getAttribute("type") || "").toLowerCase();
          if (value === null) return kind === "checkbox" || kind === "radio" ? "on" : "";
          if (kind === "number" || kind === "range" || kind === "date" || kind === "month" || kind === "week" || kind === "time" || kind === "datetime-local") return sanitise(this, value);
          return value;
        },
        set(text) {
          const kind = (this.getAttribute("type") || "").toLowerCase();
          const typed = kind === "number" || kind === "range" || kind === "date" || kind === "month" || kind === "week" || kind === "time" || kind === "datetime-local";
          this.__typed = typed ? sanitise(this, text) : String(text);
        },
      });
      Object.defineProperty(g.HTMLInputElement.prototype, "defaultValue", {
        configurable: true,
        get() {
          const value = this.getAttribute("value");
          return value === null ? "" : value;
        },
      });
    }
    const submitting = (form) => {
      if (!form) return;
      const event = new g.Event("submit", { bubbles: true, cancelable: true });
      form.dispatchEvent(event);
      if (!event.defaultPrevented) throw new Error("following a form submission needs a browser");
    };
    const clicker = {
      configurable: true,
      value: function () {
        const event = new g.Event("click", { bubbles: true, cancelable: true });
        this.dispatchEvent(event);
        if (event.defaultPrevented) return;
        const kind = (this.getAttribute("type") || "").toLowerCase();
        const tag = this.tagName.toLowerCase();
        if (tag === "input" && kind === "checkbox") {
          if (this.hasAttribute("checked")) this.removeAttribute("checked");
          else this.setAttribute("checked", "");
          this.dispatchEvent(new g.Event("input", { bubbles: true }));
          this.dispatchEvent(new g.Event("change", { bubbles: true }));
          return;
        }
        if (tag === "input" && kind === "radio") {
          const name = this.getAttribute("name");
          if (name && this.ownerDocument) {
            for (const other of this.ownerDocument.querySelectorAll('input[type="radio"]')) {
              if (other !== this && other.getAttribute("name") === name) other.removeAttribute("checked");
            }
          }
          this.setAttribute("checked", "");
          this.dispatchEvent(new g.Event("input", { bubbles: true }));
          this.dispatchEvent(new g.Event("change", { bubbles: true }));
          return;
        }
        const form = this.form || (this.closest ? this.closest("form") : null);
        if (tag === "button" && (kind === "submit" || kind === "")) {
          submitting(form);
        }
      },
    };
    Object.defineProperty(g.Element.prototype, "click", clicker);
    if (g.HTMLElement) Object.defineProperty(g.HTMLElement.prototype, "click", clicker);
    if (g.HTMLFormElement) {
      Object.defineProperty(g.HTMLFormElement.prototype, "submit", { configurable: true, value: function () { submitting(this); } });
      Object.defineProperty(g.HTMLFormElement.prototype, "requestSubmit", { configurable: true, value: function () { submitting(this); } });
    }
    const controls = (root) => Array.from(root.querySelectorAll("input, select, textarea"));
    const validityOf = (element) => {
      const tag = element.tagName ? element.tagName.toLowerCase() : "";
      const value = tag === "select" || tag === "textarea" ? element.value : element.getAttribute("value");
      const kind = (element.getAttribute("type") || "").toLowerCase();
      const raw = tag === "select" || tag === "textarea" ? element.value : (element.__typed !== undefined ? element.__typed : value);
      const valueMissing = element.hasAttribute("required") && (value === null || value === "");
      const typeMismatch = kind === "email" && raw !== null && raw !== "" && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(raw);
      const number = kind === "number" && raw !== null && raw !== "" ? Number(raw) : null;
      const min = element.getAttribute("min");
      const max = element.getAttribute("max");
      const rangeUnderflow = number !== null && min !== null && number < Number(min);
      const rangeOverflow = number !== null && max !== null && number > Number(max);
      const pattern = element.getAttribute("pattern");
      let patternMismatch = false;
      if (pattern !== null && raw !== null && raw !== "") {
        try {
          patternMismatch = !new RegExp("^(?:" + pattern + ")$").test(String(raw));
        } catch (error) {
          patternMismatch = false;
        }
      }
      const valid = !valueMissing && !typeMismatch && !rangeUnderflow && !rangeOverflow && !patternMismatch;
      return { valueMissing, typeMismatch, patternMismatch, tooLong: false, tooShort: false, rangeUnderflow, rangeOverflow, stepMismatch: false, badInput: false, customError: false, valid };
    };
    const check = (element) => {
      const answer = validityOf(element);
      element.dispatchEvent(new g.Event("invalid", { bubbles: false }));
      return answer.valid;
    };
    if (g.HTMLFormElement) {
      Object.defineProperty(g.HTMLFormElement.prototype, "checkValidity", { configurable: true, value: function () { return controls(this).map(check).every(Boolean); } });
      Object.defineProperty(g.HTMLFormElement.prototype, "reportValidity", { configurable: true, value: function () { return this.checkValidity(); } });
    }
    const formCheck = (element) => {
      if (element.tagName && element.tagName.toLowerCase() === "form") return controls(element).map(check).every(Boolean);
      return check(element);
    };
    Object.defineProperty(g.Element.prototype, "checkValidity", { configurable: true, value: function () { return formCheck(this); } });
    Object.defineProperty(g.Element.prototype, "reportValidity", { configurable: true, value: function () { return formCheck(this); } });
    Object.defineProperty(g.Element.prototype, "validity", { configurable: true, get() { return validityOf(this); } });
    Object.defineProperty(g.Element.prototype, "valueAsNumber", {
      configurable: true,
      get() {
        const raw = this.tagName && this.tagName.toLowerCase() === "input" ? this.value : this.getAttribute("value");
        const value = raw === null || raw === "" ? NaN : Number(raw);
        return Number.isNaN(value) ? NaN : value;
      },
      set(number) {
        this.setAttribute("value", String(number));
      },
    });
    for (const cell of document.querySelectorAll("td, th")) {
      for (const [name, attribute] of [["colSpan", "colspan"], ["rowSpan", "rowspan"]]) {
        const value = parseInt(cell.getAttribute(attribute), 10);
        Object.defineProperty(cell, name, { configurable: true, enumerable: false, writable: true, value: Number.isFinite(value) && value > 0 ? value : 1 });
      }
      const table = cell.closest ? cell.closest("table") : null;
      if (table) {
        const pad = table.getAttribute("cellpadding");
        if (pad !== null && /^\d+$/.test(pad.trim())) {
          for (const side of ["top", "right", "bottom", "left"]) cell.style.setProperty ? cell.style.setProperty("padding-" + side, pad.trim() + "px") : null;
        }
        const border = table.getAttribute("border");
        if (border !== null && /^\d+$/.test(border.trim()) && Number(border) > 0) {
          if (cell.style.setProperty) {
            cell.style.setProperty("border-top-width", border.trim() + "px");
            cell.style.setProperty("border-right-width", border.trim() + "px");
            cell.style.setProperty("border-bottom-width", border.trim() + "px");
            cell.style.setProperty("border-left-width", border.trim() + "px");
            cell.style.setProperty("border-top-style", "solid");
            cell.style.setProperty("border-right-style", "solid");
            cell.style.setProperty("border-bottom-style", "solid");
            cell.style.setProperty("border-left-style", "solid");
          }
        }
      }
      if (table) {
        const spacing = table.getAttribute("cellspacing");
        if (spacing !== null && /^\d+$/.test(spacing.trim()) && table.style && table.style.setProperty) {
          table.style.setProperty("border-spacing", spacing.trim() + "px");
        }
      }
      const row = cell.parentElement;
      const cells = row ? Array.from(row.children).filter((node) => node.tagName && /^(td|th)$/i.test(node.tagName)) : [];
      Object.defineProperty(cell, "cellIndex", { configurable: true, enumerable: false, get: () => cells.indexOf(cell) });
    }
    for (const row of document.querySelectorAll("tr")) {
      const table = row.closest ? row.closest("table") : null;
      const rows = table ? Array.from(table.querySelectorAll("tr")) : [];
      Object.defineProperty(row, "rowIndex", { configurable: true, enumerable: false, get: () => rows.indexOf(row) });
      const section = row.parentElement;
      const sectionRows = section ? Array.from(section.children).filter((node) => node.tagName && node.tagName.toLowerCase() === "tr") : [];
      Object.defineProperty(row, "sectionRowIndex", { configurable: true, enumerable: false, get: () => sectionRows.indexOf(row) });
    }
    const numberAttribute = (element, name, fallback) => {
      const raw = element.getAttribute(name);
      const value = raw === null || raw === "" ? NaN : Number(raw);
      return Number.isFinite(value) ? value : fallback;
    };
    for (const label of document.querySelectorAll("label")) {
      Object.defineProperty(label, "htmlFor", {
        configurable: true,
        enumerable: false,
        get() {
          return this.getAttribute("for") || "";
        },
        set(value) {
          this.setAttribute("for", String(value));
        },
      });
      Object.defineProperty(label, "control", {
        configurable: true,
        enumerable: false,
        get() {
          const target = this.getAttribute("for");
          if (target) return this.ownerDocument ? this.ownerDocument.getElementById(target) : null;
          return this.querySelector("input, select, textarea, button");
        },
      });
    }
    for (const element of document.querySelectorAll("progress")) {
      Object.defineProperty(element, "value", { configurable: true, enumerable: false, get() { return numberAttribute(this, "value", 0); }, set(value) { this.setAttribute("value", String(value)); } });
      Object.defineProperty(element, "max", { configurable: true, enumerable: false, get() { const max = numberAttribute(this, "max", 1); return max > 0 ? max : 1; }, set(value) { this.setAttribute("max", String(value)); } });
      Object.defineProperty(element, "position", { configurable: true, enumerable: false, get() { return this.hasAttribute("value") ? this.value / this.max : -1; } });
    }
    for (const element of document.querySelectorAll("meter")) {
      Object.defineProperty(element, "value", { configurable: true, enumerable: false, get() { return numberAttribute(this, "value", 0); }, set(value) { this.setAttribute("value", String(value)); } });
      Object.defineProperty(element, "min", { configurable: true, enumerable: false, get() { return numberAttribute(this, "min", 0); }, set(value) { this.setAttribute("min", String(value)); } });
      Object.defineProperty(element, "max", { configurable: true, enumerable: false, get() { return numberAttribute(this, "max", 1); }, set(value) { this.setAttribute("max", String(value)); } });
      Object.defineProperty(element, "low", { configurable: true, enumerable: false, get() { return numberAttribute(this, "low", this.min); } });
      Object.defineProperty(element, "high", { configurable: true, enumerable: false, get() { return numberAttribute(this, "high", this.max); } });
      Object.defineProperty(element, "optimum", { configurable: true, enumerable: false, get() { return numberAttribute(this, "optimum", (this.min + this.max) / 2); } });
    }
    for (const form of document.querySelectorAll("form")) {
      const fields = Array.from(form.querySelectorAll("input, select, textarea, button"));
      for (const field of fields) {
        for (const key of [field.getAttribute("name"), field.id]) {
          if (!key || key in form) continue;
          Object.defineProperty(form, key, { configurable: true, enumerable: false, value: field });
        }
      }
    }
    let activeElement = document.body || null;
    const setActive = (next) => {
      if (activeElement === next) return;
      const previous = activeElement;
      activeElement = next;
      styleCache = new WeakMap();
      if (previous) {
        previous.dispatchEvent(new g.Event("blur"));
        previous.dispatchEvent(new g.Event("focusout", { bubbles: true }));
      }
      if (next) {
        next.dispatchEvent(new g.Event("focus"));
        next.dispatchEvent(new g.Event("focusin", { bubbles: true }));
      }
    };
    if (g.Element && g.Element.prototype && typeof g.Element.prototype.setAttribute === "function") {
      const nativeSetAttribute = g.Element.prototype.setAttribute;
      Object.defineProperty(g.Element.prototype, "setAttribute", {
        configurable: true,
        writable: true,
        value: function (name, value) {
          nativeSetAttribute.call(this, name, value);
          const key = String(name).toLowerCase();
          if (/^on[a-z]+$/.test(key)) {
            const element = this;
            const handler = String(value);
            const wrapper = function (event) {
              try {
                new Function("event", handler).call(element, event);
              } catch (error) {
                note(error);
              }
            };
            element.addEventListener(key.slice(2), wrapper);
            try {
              element[key] = wrapper;
            } catch (error) {
              Object.defineProperty(element, key, { configurable: true, writable: true, value: wrapper });
            }
          }
        },
      });
    }
    if (g.document && g.document.documentElement) {
      for (const [name, axis] of [["clientWidth", "width"], ["clientHeight", "height"]]) {
        Object.defineProperty(g.document.documentElement, name, {
          configurable: true,
          get() {
            return axis === "width" ? Number(g.innerWidth) || 1280 : Number(g.innerHeight) || 800;
          },
        });
      }
    }
    if (g.Element && g.Element.prototype) {
      Object.defineProperty(g.Element.prototype, "focus", { configurable: true, writable: true, value: function () { setActive(this); } });
      Object.defineProperty(g.Element.prototype, "blur", { configurable: true, writable: true, value: function () { if (activeElement === this) setActive(null); } });
    }
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => activeElement });
    const baseHref = () => {
      const base = document.querySelector("base[href]");
      const raw = base ? base.getAttribute("href") : (g.location ? g.location.href : "");
      try {
        return new URL(raw || "", g.location ? g.location.href : "http://localhost/").href;
      } catch (error) {
        return raw || "";
      }
    };
    const resolveHref = (element) => {
      const raw = element.getAttribute("href");
      if (raw === null) return "";
      try {
        return new URL(raw, baseHref()).href;
      } catch (error) {
        return raw;
      }
    };
    for (const quote of document.querySelectorAll("blockquote[cite], q[cite]")) {
      Object.defineProperty(quote, "cite", {
        configurable: true,
        get() {
          const raw = this.getAttribute("cite");
          if (raw === null) return "";
          try {
            return new URL(raw, baseHref()).href;
          } catch (error) {
            return raw;
          }
        },
        set(value) {
          this.setAttribute("cite", String(value));
        },
      });
    }
    for (const list of document.querySelectorAll("ol")) {
      Object.defineProperty(list, "start", {
        configurable: true,
        get() {
          const raw = this.getAttribute("start");
          const value = raw === null ? NaN : parseInt(raw, 10);
          return Number.isFinite(value) ? value : 1;
        },
        set(value) {
          this.setAttribute("start", String(value));
        },
      });
      Object.defineProperty(list, "reversed", {
        configurable: true,
        get() {
          return this.hasAttribute("reversed");
        },
        set(on) {
          if (on) this.setAttribute("reversed", "");
          else this.removeAttribute("reversed");
        },
      });
    }
    for (const group of document.querySelectorAll("optgroup")) {
      Object.defineProperty(group, "label", {
        configurable: true,
        get() {
          return this.getAttribute("label") || "";
        },
        set(value) {
          this.setAttribute("label", String(value));
        },
      });
      Object.defineProperty(group, "disabled", {
        configurable: true,
        get() {
          return this.hasAttribute("disabled");
        },
        set(on) {
          if (on) this.setAttribute("disabled", "");
          else this.removeAttribute("disabled");
        },
      });
    }
    for (const link of document.querySelectorAll("a[href], link[href], area[href]")) {
      Object.defineProperty(link, "href", {
        configurable: true,
        get() {
          return resolveHref(this);
        },
        set(value) {
          this.setAttribute("href", String(value));
        },
      });
    }
    for (const image of document.querySelectorAll("img")) {
      const decline = () => {
        note("image load state needs a resource loader this engine does not have");
        throw new Error("image load state needs a resource loader this engine does not have");
      };
      Object.defineProperty(image, "complete", { configurable: true, get: decline });
      Object.defineProperty(image, "naturalWidth", { configurable: true, get: decline });
      Object.defineProperty(image, "src", {
        configurable: true,
        get() {
          const raw = this.getAttribute("src");
          if (raw === null) return "";
          try {
            return new URL(raw, baseHref()).href;
          } catch (error) {
            return raw;
          }
        },
        set(value) {
          this.setAttribute("src", String(value));
        },
      });
    }
    if (g.Element && g.Element.prototype && typeof g.Element.prototype.matches === "function") {
      const nativeMatches = g.Element.prototype.matches;
      const statefulSelector = /:(disabled|enabled|checked)\b/;
      Object.defineProperty(g.Element.prototype, "matches", {
        configurable: true,
        writable: true,
        value: function (selector) {
          const text = String(selector);
          if (statefulSelector.test(text)) {
            try {
              return matchesSimple(this, text) === true;
            } catch (error) {
              return nativeMatches.call(this, text);
            }
          }
          return nativeMatches.call(this, text);
        },
      });
    }
    if (document.querySelector('script[type="module" i]')) {
      note("module scripts need a module loader this engine does not have");
      throw new Error("module scripts need a module loader this engine does not have");
    }
    inline(document);
    Object.defineProperty(document, "readyState", { configurable: true, writable: true, value: "loading" });
    return true;
  });

  fixed("__scripts", () =>
    JSON.stringify(
      Array.from(g.document.querySelectorAll("script"), (s) => ({
        src: s.getAttribute("src") || "",
        text: s.textContent || "",
        type: (s.getAttribute("type") || "").toLowerCase(),
        defer: s.hasAttribute("defer") || s.hasAttribute("async"),
        nomodule: s.hasAttribute("nomodule"),
      }))
    )
  );
  fixed("__ready", (state) => {
    try {
      if (state === "complete") {
        g.document.readyState = "interactive";
        g.document.dispatchEvent(new g.Event("DOMContentLoaded", { bubbles: true }));
        g.document.readyState = "complete";
        const event = new g.Event("load");
        windowDispatch(event);
        if (typeof g.onload === "function") g.onload(event);
      } else {
        g.document.readyState = state;
      }
    } catch (e) {
      note(e);
    }
    return true;
  });
  fixed("__done", () => Boolean(g.document.body && g.document.body.hasAttribute("data-done")));
  fixed("__html", () => "<!doctype html>" + g.document.documentElement.outerHTML);

  class VirtualDate extends RealDate {
    constructor(...args) {
      if (args.length) super(...args);
      else super(clock);
    }
    static now() {
      if (inPage && clock > 0) clockRead = true;
      return clock;
    }
  }
  fixed("Date", VirtualDate);
})();
