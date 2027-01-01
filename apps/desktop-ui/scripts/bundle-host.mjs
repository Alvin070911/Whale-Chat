import { build } from "esbuild";
import { cpSync, mkdirSync } from "node:fs";
import path from "node:path";
const repo = path.resolve(process.cwd(), "..", "..");
const outDir = path.join(repo, "build", "WhaleChat-win32-x64", "resources");
mkdirSync(outDir, { recursive: true });
await build({
  entryPoints: [path.join(repo, "apps", "host-node", "src", "bin.ts")],
  outfile: path.join(outDir, "host.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["ws", "bufferutil", "utf-8-validate"],
  // CJS dependencies such as selfsigned may call require("node:crypto").
  // Provide createRequire to the ESM bundle instead of esbuild's throwing shim.
  banner: { js: "import { createRequire as __whaleHostCreateRequire } from 'node:module'; const require = __whaleHostCreateRequire(import.meta.url);" },
  logLevel: "warning",
});
// 装扮资源跟着主机走，主机在 host.mjs 同级找 deco/
cpSync(path.join(repo, "apps", "host-node", "assets", "deco"), path.join(outDir, "deco"), { recursive: true });
// 人格参考模板 / 节假日数据也跟着主机走（v1.4）：host.mjs 同级 persona/ 与 calendar/
cpSync(path.join(repo, "apps", "host-node", "assets", "persona"), path.join(outDir, "persona"), { recursive: true });
cpSync(path.join(repo, "apps", "host-node", "assets", "calendar"), path.join(outDir, "calendar"), { recursive: true });
console.log("host.mjs rebuilt");
