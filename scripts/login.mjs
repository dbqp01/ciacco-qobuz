import { ensureDataDir, pluginDataDir, saveStoredToken } from "../src/config.mjs";
import { QobuzClient } from "../src/qobuz.mjs";

async function main() {
  const username = process.env.QOBUZ_EMAIL?.trim();
  const password = process.env.QOBUZ_PASSWORD;
  if (!username || !password) {
    console.error("Define QOBUZ_EMAIL y QOBUZ_PASSWORD antes de ejecutar este script.");
    process.exitCode = 2;
    return;
  }
  const dataDir = ensureDataDir(pluginDataDir());
  const client = new QobuzClient({ dataDir });
  const credentials = await client.discoverCredentials();
  const query = new URLSearchParams({
    username,
    password,
    device_manufacturer_id: "ciacco-qobuz-sidecar",
  });
  const response = await fetch(
    `https://www.qobuz.com/api.json/0.2/user/login?${query}`,
    {
      headers: {
        Accept: "application/json",
        "X-App-Id": credentials.appId,
        "User-Agent": "Mozilla/5.0",
      },
    },
  );
  const payload = await response.json().catch(() => ({}));
  const token = typeof payload?.user_auth_token === "string"
    ? payload.user_auth_token.trim()
    : "";
  if (!response.ok || !token) {
    console.error("Qobuz no aceptó las credenciales.");
    process.exitCode = 1;
    return;
  }
  saveStoredToken(dataDir, token);
  console.log(`Token Qobuz guardado en ${dataDir}`);
}

await main();
