import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function findGlobalPiRoot() {
  const candidates = [];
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
    if (existsSync(join(root, "dist/index.d.ts"))) {
      return root;
    }
  }

  throw new Error(
    "Could not locate global @earendil-works/pi-coding-agent installation. Install pi globally first.",
  );
}

const piRoot = findGlobalPiRoot();
const tempConfigPath = resolve(".tsconfig.typecheck.json");

const tempConfig = {
  extends: "./tsconfig.json",
  compilerOptions: {
    baseUrl: ".",
    paths: {
      "@earendil-works/pi-coding-agent": [join(piRoot, "dist/index.d.ts")],
      "@earendil-works/pi-tui": [
        join(piRoot, "node_modules/@earendil-works/pi-tui/dist/index.d.ts"),
      ],
      "@earendil-works/pi-ai": [
        join(piRoot, "node_modules/@earendil-works/pi-ai/dist/index.d.ts"),
      ],
      typebox: [join(piRoot, "node_modules/typebox/build/index.d.mts")],
    },
  },
};

writeFileSync(tempConfigPath, JSON.stringify(tempConfig, null, 2));
try {
  const tscBin = resolve(
    "node_modules/.bin",
    process.platform === "win32" ? "tsc.cmd" : "tsc",
  );
  const res = spawnSync(tscBin, ["-p", tempConfigPath, "--noEmit"], {
    stdio: "inherit",
  });
  process.exitCode = res.status ?? 1;
} finally {
  try {
    unlinkSync(tempConfigPath);
  } catch {
    // ignore
  }
}
