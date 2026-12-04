// Build the signed Windows installer + updater artifacts locally.
//
//   npm run release
//
// Signing uses TAURI_SIGNING_PRIVATE_KEY if set (as in CI), otherwise the
// key generated at ~/.tauri/hazuki.key. Never commit the private key.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const env = { ...process.env };
if (!env.TAURI_SIGNING_PRIVATE_KEY) {
  const keyPath = join(homedir(), ".tauri", "hazuki.key");
  if (!existsSync(keyPath)) {
    console.error(`No signing key: set TAURI_SIGNING_PRIVATE_KEY or create ${keyPath}`);
    process.exit(1);
  }
  env.TAURI_SIGNING_PRIVATE_KEY = readFileSync(keyPath, "utf8");
  env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ??= "";
}

const result = spawnSync(
  "npx",
  ["tauri", "build", "--config", "src-tauri/tauri.release.conf.json", ...process.argv.slice(2)],
  { stdio: "inherit", env, shell: true },
);
process.exit(result.status ?? 1);
