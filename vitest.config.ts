import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defineConfig } from "vitest/config";

function resolveGlobalPiRoot(): string {
  const candidates: string[] = [];
  const binNextToNode = join(dirname(process.execPath), "pi");
  if (existsSync(binNextToNode)) {
    candidates.push(binNextToNode);
  }
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const out = execFileSync(cmd, ["pi"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
    if (out && existsSync(out)) {
      candidates.push(out);
    }
  } catch {
    // ignore
  }

  for (const bin of candidates) {
    const realCli = realpathSync(bin);
    const root = resolve(dirname(realCli), "../..");
    if (existsSync(join(root, "dist/index.js"))) {
      return root;
    }
  }

  throw new Error(
    "Could not locate global @earendil-works/pi-coding-agent installation. Install pi globally first.",
  );
}

const piRoot = resolveGlobalPiRoot();

export default defineConfig({
  resolve: {
    alias: {
      "@earendil-works/pi-coding-agent": join(piRoot, "dist/index.js"),
      "@earendil-works/pi-tui": join(piRoot, "node_modules/@earendil-works/pi-tui/dist/index.js"),
      "@earendil-works/pi-ai": join(piRoot, "node_modules/@earendil-works/pi-ai/dist/index.js"),
      typebox: join(piRoot, "node_modules/typebox/build/index.mjs"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 15000,
  },
});
