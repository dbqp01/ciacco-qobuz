import { createServer as createHttpServer } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_ORIGIN,
  ensureDataDir,
  loadOrCreateSidecarToken,
  pluginDataDir,
  resolveUserToken,
  saveStoredToken,
} from "./config.mjs";
import { captureInTemporaryBrowser } from "@ciacco/provider-kit/browser-login";
import { QobuzClient, QobuzError } from "./qobuz.mjs";
import { StreamRegistry } from "./streams.mjs";

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function sendError(response, status, code, message) {
  sendJson(response, status, { error: { code, message } });
}

function methodNotAllowed(response, allowed) {
  response.setHeader("Allow", allowed);
  sendError(response, 405, "method_not_allowed", "Método no permitido");
}

function bearer(request) {
  const raw = request.headers.authorization;
  if (typeof raw !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1].trim() : null;
}

async function readJsonBody(request) {
  const contentType = String(request.headers["content-type"] || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    throw new QobuzError(415, "unsupported_media_type", "Se requiere application/json");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new QobuzError(413, "payload_too_large", "El cuerpo es demasiado grande");
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new QobuzError(400, "invalid_json", "El cuerpo JSON no es válido");
  }
}

function decodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new QobuzError(400, "invalid_url", "Identificador de ruta inválido");
  }
}

function pageFrom(searchParams) {
  const raw = searchParams.get("page");
  return raw === null || raw === "" ? 0 : raw;
}

function looksLikeToken(value) {
  return (
    typeof value === "string" &&
    value.length >= 24 &&
    value.length <= 4096 &&
    /^[A-Za-z0-9+/=_.-]+$/.test(value) &&
    !/^https?:/i.test(value)
  );
}

function tokenFromJson(value) {
  if (typeof value === "string") {
    const text = value.trim();
    if (!text.startsWith("{") && !text.startsWith("[")) return null;
    try {
      return tokenFromJson(JSON.parse(text));
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  if (looksLikeToken(value.user_auth_token)) return value.user_auth_token;
  for (const child of Object.values(value)) {
    const found = tokenFromJson(child);
    if (found) return found;
  }
  return null;
}

function qobuzTokenCandidates({ cookies, storage, responses }) {
  const candidates = new Set();
  for (const response of responses || []) {
    const token = tokenFromJson(response.body);
    if (looksLikeToken(token)) candidates.add(token);
  }
  for (const cookie of cookies || []) {
    const name = String(cookie.name || "");
    if (/user_auth_token|qobuz.*token|auth.*token|^token$/i.test(name) && looksLikeToken(cookie.value)) {
      candidates.add(cookie.value);
    }
  }
  const walk = (value, path) => {
    if (typeof value === "string") {
      const fromJson = tokenFromJson(value);
      if (looksLikeToken(fromJson)) candidates.add(fromJson);
      if (
        /token|auth|qobuz|user/i.test(path) &&
        !/email|name|url|cover|image|genre/i.test(path) &&
        looksLikeToken(value)
      ) {
        candidates.add(value);
      }
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (/token|auth|qobuz|user/i.test(key) && looksLikeToken(child)) {
        candidates.add(child);
      }
      walk(child, `${path}.${key}`);
    }
  };
  walk(storage || {}, "storage");
  return [...candidates];
}

export function createPluginServer(options = {}) {
  const origin = options.origin || DEFAULT_ORIGIN;
  const dataDir = options.dataDir || ensureDataDir(pluginDataDir());
  const sidecarToken =
    options.sidecarToken || loadOrCreateSidecarToken(dataDir, origin);
  const client =
    options.client || new QobuzClient({ dataDir, env: options.env });
  const registry =
    options.registry ||
    new StreamRegistry({
      client,
      origin,
      fetch: options.fetch,
      allowLocalAudio: options.allowLocalAudio,
    });
  const expectedHost = new URL(origin).host;
  let browserLogin = null;
  let capturedToken = null;

  async function startBrowserLogin() {
    if (browserLogin?.state === "pending") return browserLogin;
    browserLogin = { state: "pending" };
    captureInTemporaryBrowser({
      url: "https://play.qobuz.com/login",
      inspect: async (snapshot) => {
        for (const candidate of qobuzTokenCandidates(snapshot).slice(0, 4)) {
          if ((await client.authStatus(candidate)).authenticated) return candidate;
        }
        return null;
      },
      timeoutMs: 300_000,
    })
      .then((token) => {
        if (!looksLikeToken(token)) throw new Error("Qobuz no entregó un token válido.");
        saveStoredToken(dataDir, token);
        capturedToken = token;
        browserLogin = { state: "done" };
      })
      .catch((error) => {
        browserLogin = {
          state: "failed",
          error: error instanceof Error ? error.message : "No se pudo iniciar sesión en Qobuz.",
        };
      });
    return browserLogin;
  }

  function browserStatus() {
    if (browserLogin?.state === "pending") {
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "browser",
        state: "pending",
      };
    }
    if (browserLogin?.state === "failed") {
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "browser",
        state: "failed",
        error: browserLogin.error,
      };
    }
    return null;
  }

  return createHttpServer(async (request, response) => {
    try {
      if (request.headers.host !== expectedHost) {
        sendError(response, 403, "invalid_host", "Host no permitido");
        return;
      }
      const url = new URL(request.url || "/", origin);
      const segments = url.pathname
        .split("/")
        .filter(Boolean)
        .map(decodeSegment);
      if (segments[0] !== "v1") {
        sendError(response, 404, "not_found", "Ruta no encontrada");
        return;
      }
      const method = request.method || "GET";
      const route = segments.slice(1);
      const user = resolveUserToken(request, sidecarToken, dataDir, options.env);
      if (capturedToken) user.token = capturedToken;

      if (route.length === 1 && route[0] === "health") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        const status = await client.authStatus(user.token);
        sendJson(response, 200, { status: status.authenticated ? "ok" : "degraded" });
        return;
      }
      const presented = bearer(request);
      if (!presented || (presented !== sidecarToken && !user.token)) {
        sendError(response, 401, "invalid_token", "Credencial del sidecar inválida");
        return;
      }

      if (route.length === 1 && route[0] === "home") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getHome(user.token));
        return;
      }
      if (route.length === 1 && route[0] === "search") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(
          response,
          200,
          await client.search(
            user.token,
            url.searchParams.get("q"),
            url.searchParams.get("kind") || "all",
            pageFrom(url.searchParams),
          ),
        );
        return;
      }
      if (route.length === 2 && route[0] === "streams" && route[1] === "resolve") {
        if (method !== "POST") return methodNotAllowed(response, "POST");
        const body = await readJsonBody(request);
        const remoteId =
          typeof body.remoteId === "string" || typeof body.remoteId === "number"
            ? String(body.remoteId)
            : "";
        const quality = typeof body.quality === "string" ? body.quality : null;
        sendJson(
          response,
          200,
          await registry.resolve(remoteId, quality, user.token),
        );
        return;
      }
      if (route.length === 2 && route[0] === "albums") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getAlbum(user.token, route[1]));
        return;
      }
      if (route.length === 2 && route[0] === "playlists") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getPlaylist(user.token, route[1]));
        return;
      }
      if (route.length === 2 && route[0] === "artists") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getArtist(user.token, route[1]));
        return;
      }
      if (route.length === 2 && route[0] === "related") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(response, 200, await client.getRelated(user.token, route[1]));
        return;
      }
      if (route.length === 3 && route[0] === "radio") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        sendJson(
          response,
          200,
          await client.getRadio(
            user.token,
            route[1],
            route[2],
            pageFrom(url.searchParams),
          ),
        );
        return;
      }
      if (route.length === 2 && route[0] === "auth" && route[1] === "status") {
        if (method !== "GET") return methodNotAllowed(response, "GET");
        const pending = browserStatus();
        if (pending) return sendJson(response, 200, pending);
        sendJson(response, 200, await client.authStatus(user.token));
        return;
      }
      if (route.length === 2 && route[0] === "auth" && route[1] === "device") {
        if (method !== "POST") return methodNotAllowed(response, "POST");
        await readJsonBody(request);
        if (browserLogin?.state === "pending") {
          sendJson(response, 200, browserStatus());
          return;
        }
        if (browserLogin?.state === "failed") browserLogin = null;
        const current = await client.authStatus(user.token);
        if (current.authenticated) {
          sendJson(response, 200, current);
          return;
        }
        await startBrowserLogin();
        sendJson(response, 200, browserStatus());
        return;
      }
      if (route.length === 2 && route[0] === "auth" && route[1] === "logout") {
        if (method !== "POST") return methodNotAllowed(response, "POST");
        await readJsonBody(request);
        sendJson(response, 200, {
          authenticated: false,
          libraryImportAvailable: false,
          method: "token",
          state: "failed",
          error: "Borra el token de usuario Qobuz en Configurar para cerrar la sesión.",
        });
        return;
      }
      if (route.length === 2 && route[0] === "audio") {
        if (method !== "GET" && method !== "HEAD") {
          return methodNotAllowed(response, "GET, HEAD");
        }
        const record = registry.get(route[1], bearer(request) || "");
        if (!record) {
          sendError(response, 401, "invalid_stream", "Enlace de audio inválido o caducado");
          return;
        }
        try {
          await registry.serve(request, response, record);
        } catch (error) {
          if (!response.headersSent) {
            sendError(
              response,
              error.statusCode || 502,
              "audio_proxy_error",
              "No se pudo reproducir el audio de Qobuz",
            );
          } else {
            response.destroy();
          }
        }
        return;
      }
      sendError(response, 404, "not_found", "Ruta no encontrada");
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (error instanceof QobuzError) {
        sendError(response, error.status, error.code, error.message);
        return;
      }
      sendError(response, 500, "internal_error", "No se pudo completar la operación en Qobuz");
    }
  });
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
}

if (isEntryPoint()) {
  const origin = DEFAULT_ORIGIN;
  const dataDir = ensureDataDir(pluginDataDir());
  const sidecarToken = loadOrCreateSidecarToken(dataDir, origin);
  const client = new QobuzClient({ dataDir });
  client.prefetch();
  const server = createPluginServer({ origin, dataDir, sidecarToken, client });
  const port = new URL(origin).port;
  server.on("error", (error) => {
    console.error(`No se pudo iniciar el plugin Qobuz: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(Number(port), "127.0.0.1", () => {
    console.log(`Plugin Qobuz escuchando en ${origin}`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
