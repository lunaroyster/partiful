import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AuthError, type Credentials } from "./client.ts";

export const CONFIG_PATH = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "partiful", "auth.json");

/** PARTIFUL_REFRESH_TOKEN wins over the saved file. */
export function loadCredentials(): Credentials {
  const env = process.env.PARTIFUL_REFRESH_TOKEN;
  if (env) return { refreshToken: env };
  if (existsSync(CONFIG_PATH)) {
    const saved = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    if (saved?.refreshToken) return { refreshToken: saved.refreshToken };
  }
  throw new AuthError("Not logged in. Run `partiful login` (or set PARTIFUL_REFRESH_TOKEN).");
}

export function saveCredentials(creds: Credentials): void {
  mkdirSync(dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  writeFileSync(CONFIG_PATH, JSON.stringify(creds, null, 2) + "\n", { mode: 0o600 });
  chmodSync(CONFIG_PATH, 0o600);
}
