import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";

const out = new URL("../gen/", import.meta.url).pathname;
mkdirSync(out, { recursive: true });
await build({ entryPoints: ["dom.js"], bundle: true, format: "iife", minify: true, platform: "browser", target: "es2020", outfile: out + "dom.js", legalComments: "inline" });
const libs = {
  "react.js": "react/umd/react.production.min.js",
  "react-dom.js": "react-dom/umd/react-dom.production.min.js",
  "vue.js": "vue/dist/vue.global.prod.js",
  "preact.mjs": "preact/dist/preact.mjs",
  "jquery.js": "jquery/dist/jquery.min.js",
};
for (const [name, path] of Object.entries(libs)) copyFileSync("node_modules/" + path, out + name);
execFileSync("go", ["run", "./compile", "gen/dom.js", "gen/dom.qbc"], { cwd: new URL("..", import.meta.url).pathname, stdio: "inherit" });
