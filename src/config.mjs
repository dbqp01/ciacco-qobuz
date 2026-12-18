import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PLUGIN_ID = "qobuz";
export const DEFAULT_ORIGIN = "http://127.0.0.1:7399";
const MAX_CONFIG_BYTES = 64 * 1024;

export function pluginDataDir(env = process.env, platform = process.platform) {
  const tokenRoot = env.CIACCO_PLUGIN_TOKEN_DIR?.trim();
  if (tokenRoot) return path.join(tokenRoot, PLUGIN_ID);
  const pluginData = env.CIACCO_PLUGIN_DATA_DIR?.trim();
  if (pluginData) return pluginData;
  if (platform === "win32") {
    const roaming = env.APPDATA?.trim() || env.LOCALAPPDATA?.trim();
    if (!roaming) throw new Error("APPDATA no está definido");
    return path.join(roaming, "Ciacco", "plugins", PLUGIN_ID);
  }
  const xdg = env.XDG_DATA_HOME?.trim();
  const base = xdg || path.join(os.homedir(), ".local", "share");
  return path.join(base, "ciacco", "plugins", PLUGIN_ID);
}

export function ensureDataDir(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return dataDir;
}

function writePrivateAtomic(filePath, content) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temporary, filePath);
    if (process.platform !== "win32") fs.chmodSync(filePath, 0o600);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function readSmallJson(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function validCredential(value, origin) {
  return (
    value &&
    value.pluginId === PLUGIN_ID &&
    value.origin === origin &&
    typeof value.token === "string" &&
    /^qzp_[a-f0-9]{64}$/.test(value.token)
  );
}

export function loadOrCreateSidecarToken(dataDir, origin) {
  const filePath = path.join(dataDir, "sidecar.json");
  const existing = readSmallJson(filePath);
  if (validCredential(existing, origin)) return existing.token;
  const token = `qzp_${randomBytes(32).toString("hex")}`;
  ensureDataDir(dataDir);
  writePrivateAtomic(
    filePath,
    `${JSON.stringify({ pluginId: PLUGIN_ID, origin, token }, null, 2)}\n`,
  );
  return token;
}

export function loadStoredToken(dataDir) {
  const stored = readSmallJson(path.join(dataDir, "config.json"));
  const token = typeof stored?.userAuthToken === "string"
    ? stored.userAuthToken.trim()
    : "";
  return token || null;
}

export function saveStoredToken(dataDir, token) {
  const value = String(token || "").trim();
  if (!value || value.length > 4096 || /[\s\0-\x1f\x7f]/.test(value)) {
    throw new Error("Token de usuario Qobuz inválido");
  }
  ensureDataDir(dataDir);
  writePrivateAtomic(
    path.join(dataDir, "config.json"),
    `${JSON.stringify({ userAuthToken: value }, null, 2)}\n`,
  );
}

export function bearerToken(request) {
  const raw = request.headers.authorization;
  if (typeof raw !== "string" || raw.length > 8192) return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1].trim() : null;
}

export function resolveUserToken(request, sidecarToken, dataDir, env = process.env) {
  const bearer = bearerToken(request);
  if (bearer && bearer !== sidecarToken) {
    return { token: bearer, source: "plugin-config" };
  }
  const fromEnvironment = env.QOBUZ_USER_AUTH_TOKEN?.trim();
  if (fromEnvironment) return { token: fromEnvironment, source: "environment" };
  const stored = loadStoredToken(dataDir);
  return stored
    ? { token: stored, source: "config.json" }
    : { token: null, source: "none" };
}

export function loadCredentialCache(dataDir) {
  const value = readSmallJson(path.join(dataDir, "credentials.json"));
  if (
    !value ||
    !/^\d{9}$/.test(String(value.appId || "")) ||
    !Array.isArray(value.secrets) ||
    !value.secrets.every((secret) => typeof secret === "string") ||
    !Number.isFinite(value.expiresAt)
  ) {
    return null;
  }
  return value;
}

export function saveCredentialCache(dataDir, value) {
  ensureDataDir(dataDir);
  writePrivateAtomic(
    path.join(dataDir, "credentials.json"),
    `${JSON.stringify(value)}\n`,
  );
}
