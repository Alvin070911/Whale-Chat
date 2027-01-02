import { build } from "esbuild";
import { mkdirSync } from "node:fs";

mkdirSync("dist-electron", { recursive: true });

await build({
  entryPoints: ["electron/main.ts"],
  outfile: "dist-electron/main.cjs",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["electron"],
  define: {
    __WHALECHAT_EXPECTED_SIGNER_THUMBPRINT__: JSON.stringify(
      process.env.WHALECHAT_WINDOWS_SIGNER_THUMBPRINT ?? "",
    ),
  },
  logLevel: "warning",
});

await build({
  entryPoints: ["electron/preload.ts"],
  outfile: "dist-electron/preload.cjs",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["electron"],
  logLevel: "warning",
});

console.log("electron 主进程已构建");
