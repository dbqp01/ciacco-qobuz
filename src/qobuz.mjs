import { createHash } from "node:crypto";
import {
  loadCredentialCache,
  saveCredentialCache,
} from "./config.mjs";

const API_BASE = "https://www.qobuz.com/api.json/0.2";
const LOGIN_BASE = "https://play.qobuz.com";
const PUBLIC_KEY_SOURCE = "https://flacdownloader.com/api/qobuz/keys";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const PAGE_SIZE = 25;
const TRACK_PAGE_SIZE = 100;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;
const CREDENTIAL_TTL_MS = 24 * 60 * 60 * 1000;
const PROBE_TRACK = "19512574";

export class QobuzError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "QobuzError";
    this.status = status;
    this.code = code;
  }
}

function invalid(message) {
  return new QobuzError(400, "invalid_argument", message);
}

function authRequired(message = "Configura tu token de usuario Qobuz.") {
  return new QobuzError(401, "auth_required", message);
}

function requireId(value, kind = "recurso") {
  const id = String(value ?? "").trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) {
    throw invalid(`El identificador de ${kind} no es válido`);
  }
  return id;
}

function normalizePage(value) {
  const page = Number(value ?? 0);
  if (!Number.isSafeInteger(page) || page < 0 || page > 100_000) {
    throw invalid("La página debe ser un entero no negativo");
  }
  return page;
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function imageUrl(value) {
  return /^https:\/\//i.test(value || "") ? value : undefined;
}

function imageOf(item) {
  const image = item?.image;
  if (image) {
    for (const key of ["extralarge", "large", "medium", "small"]) {
      const value = text(image[key]);
      if (value && !value.includes("2a96cbd8b46e442fc41c2b86b821562f")) {
        const url = imageUrl(value);
        if (url) return url;
      }
    }
  }
  if (Array.isArray(item?.images300) && item.images300.length > 0) {
    return imageUrl(text(item.images300[0]));
  }
  if (item?.album) return imageOf(item.album);
  if (item?.artist) return imageOf(item.artist);
  return undefined;
}

function artistsOf(item) {
  const names = [];
  if (item?.performer?.name) names.push(item.performer.name);
  if (item?.artist?.name) names.push(item.artist.name);
  if (Array.isArray(item?.artists)) {
    for (const artist of item.artists) names.push(artist?.name);
  }
  return [...new Set(names.map(text).filter(Boolean))];
}

function yearFromTimestamp(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return undefined;
  return new Date(number * 1000).getUTCFullYear();
}

export function mapTrack(track, albumContext, options = {}) {
  const id = String(track?.id ?? "").trim();
  if (!/^\d+$/.test(id)) return null;
  const album = track.album || albumContext;
  const mapped = {
    kind: "track",
    remoteId: id,
    title: text(track.title),
    artists: artistsOf(track),
    album: text(album?.title),
    durationMs: Math.max(0, Number(track.duration || 0) * 1000),
    lossless:
      options.losslessAllowed !== false &&
      Number(track.maximum_bit_depth || 0) >= 16,
  };
  const artwork = imageOf(track) || imageOf(album);
  if (artwork) mapped.artworkUrl = artwork;
  return mapped;
}

export function mapAlbum(album) {
  const id = String(album?.id ?? album?.qobuz_id ?? "").trim();
  if (!/^\d+$/.test(id)) return null;
  const mapped = {
    kind: "album",
    remoteId: id,
    title: text(album.title),
    artists: artistsOf(album),
  };
  const year = yearFromTimestamp(album.released_at);
  if (year) mapped.year = year;
  const artwork = imageOf(album);
  if (artwork) mapped.artworkUrl = artwork;
  return mapped;
}

export function mapArtist(artist) {
  const id = String(artist?.id ?? "").trim();
  if (!/^\d+$/.test(id)) return null;
  const mapped = {
    kind: "artist",
    remoteId: id,
    name: text(artist.name),
  };
  const artwork = imageOf(artist);
  if (artwork) mapped.artworkUrl = artwork;
  return mapped;
}

export function mapPlaylist(playlist) {
  const id = String(playlist?.id ?? "").trim();
  if (!/^\d+$/.test(id)) return null;
  const mapped = {
    kind: "playlist",
    remoteId: id,
    title: text(playlist.name),
  };
  const count = Number(playlist.tracks_count ?? playlist.nb_tracks);
  if (Number.isFinite(count) && count >= 0) mapped.trackCount = count;
  const artwork = imageOf(playlist);
  if (artwork) mapped.artworkUrl = artwork;
  return mapped;
}

function decodeSecrets(bundle) {
  const timezones = new Map();
  for (const match of bundle.matchAll(
    /[a-z]\.initialSeed\("([\w=]+)",window\.utimezone\.([a-z]+)\)/g,
  )) {
    timezones.set(match[2], [match[1]]);
  }
  const names = [...timezones.keys()];
  if (names.length >= 2) {
    const second = timezones.get(names[1]);
    timezones.delete(names[1]);
    timezones.set(names[1], second);
  }
  for (const match of bundle.matchAll(
    /name:"\w+\/([A-Z][a-z]+)",info:"([\w=]+)",extras:"([\w=]+)"/g,
  )) {
    const timezone = match[1].toLowerCase();
    if (!timezones.has(timezone)) timezones.set(timezone, []);
    timezones.get(timezone).push(match[2], match[3]);
  }
  const secrets = [];
  for (const parts of timezones.values()) {
    try {
      const raw = parts.join("");
      const decoded = Buffer.from(raw.slice(0, -44), "base64")
        .toString("utf8")
        .trim();
      if (decoded) secrets.push(decoded);
    } catch {}
  }
  return [...new Set(secrets)];
}

export function extractQobuzCredentials(loginHtml, bundle) {
  const bundlePath = /<script src="(\/resources\/\d+\.\d+\.\d+-[a-z]\d{3}\/bundle\.js)"><\/script>/.exec(
    loginHtml,
  )?.[1];
  if (!bundlePath || !bundle) return null;
  const appMatch = /production:\{api:\{appId:"(\d{9})",appSecret:"(\w{32})/.exec(
    bundle,
  );
  if (!appMatch) return null;
  return {
    bundlePath,
    appId: appMatch[1],
    secrets: decodeSecrets(bundle),
  };
}

function canonicalFor(signatureParams, timestamp, secret) {
  const keys = Object.keys(signatureParams).sort();
  let data = "trackgetFileUrl";
  for (const key of keys) data += `${key}${signatureParams[key]}`;
  data += `${timestamp}${secret}`;
  return createHash("md5").update(data, "utf8").digest("hex");
}

export class QobuzClient {
  constructor(options = {}) {
    this.fetch = options.fetch || globalThis.fetch;
    this.now = options.now || Date.now;
    this.dataDir = options.dataDir;
    this.env = options.env || process.env;
    this.cachedCredentials = loadCredentialCache(this.dataDir);
    this.credentialsPromise = null;
    this.prefetchPromise = null;
  }

  async fetchText(url, maxBytes = 16 * 1024 * 1024) {
    const response = await this.fetch(url, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/javascript,*/*" },
    });
    if (!response.ok) throw new QobuzError(502, "upstream_error", "No se pudo consultar Qobuz");
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > maxBytes) {
      await response.body?.cancel();
      throw new QobuzError(502, "response_too_large", "El bundle de Qobuz es demasiado grande");
    }
    const value = await response.text();
    if (Buffer.byteLength(value, "utf8") > maxBytes) {
      throw new QobuzError(502, "response_too_large", "El bundle de Qobuz es demasiado grande");
    }
    return value;
  }

  async discoverCredentials() {
    if (
      this.cachedCredentials &&
      this.cachedCredentials.expiresAt > this.now() + 60_000
    ) {
      return this.cachedCredentials;
    }
    if (this.credentialsPromise) return this.credentialsPromise;
    this.credentialsPromise = (async () => {
      let extracted = null;
      if (this.env.QOBUZ_APP_ID && this.env.QOBUZ_APP_SECRET) {
        extracted = {
          appId: this.env.QOBUZ_APP_ID.trim(),
          secrets: [this.env.QOBUZ_APP_SECRET.trim()],
        };
      }
      if (!extracted) {
        try {
          const response = await this.fetch(PUBLIC_KEY_SOURCE, {
            signal: AbortSignal.timeout(5_000),
            headers: { Accept: "application/json", "User-Agent": USER_AGENT },
          });
          if (response.ok) {
            const keys = await response.json().catch(() => null);
            if (
              keys &&
              /^\d{9}$/.test(String(keys.appId || "")) &&
              typeof keys.appSecret === "string" &&
              keys.appSecret.length >= 16
            ) {
              extracted = { appId: keys.appId, secrets: [keys.appSecret] };
            }
          } else {
            await response.body?.cancel().catch(() => {});
          }
        } catch {}
      }
      if (!extracted) {
        const login = await this.fetchText(`${LOGIN_BASE}/login`, 2 * 1024 * 1024);
        const bundlePath = /<script src="(\/resources\/\d+\.\d+\.\d+-[a-z]\d{3}\/bundle\.js)"><\/script>/.exec(
          login,
        )?.[1];
        if (!bundlePath) throw new Error("Bundle de Qobuz no localizado");
        const bundle = await this.fetchText(`${LOGIN_BASE}${bundlePath}`);
        extracted = extractQobuzCredentials(login, bundle);
      }
      if (!extracted) throw new Error("Credenciales de Qobuz no localizadas");
      const cached = {
        appId: extracted.appId,
        secrets: extracted.secrets,
        selectedSecret: null,
        expiresAt: this.now() + CREDENTIAL_TTL_MS,
      };
      this.cachedCredentials = cached;
      saveCredentialCache(this.dataDir, cached);
      return cached;
    })().finally(() => {
      this.credentialsPromise = null;
    });
    return this.credentialsPromise;
  }

  prefetch() {
    if (!this.prefetchPromise) {
      this.prefetchPromise = this.discoverCredentials().catch(() => null);
    }
    return this.prefetchPromise;
  }

  invalidateSecret() {
    if (!this.cachedCredentials) return;
    this.cachedCredentials.selectedSecret = null;
    saveCredentialCache(this.dataDir, this.cachedCredentials);
  }

  async rawSignedTrackUrl(token, secret, formatId, trackId) {
    const timestamp = String(this.now() / 1000);
    const params = {
      format_id: formatId,
      intent: "stream",
      track_id: trackId,
    };
    const signature = canonicalFor(params, timestamp, secret);
    const credentials = await this.discoverCredentials();
    const query = new URLSearchParams({
      ...params,
      request_ts: timestamp,
      request_sig: signature,
      app_id: credentials.appId,
    });
    if (token) query.set("user_auth_token", token);
    return this.fetch(`${API_BASE}/track/getFileUrl?${query}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Accept: "application/json",
        "User-Agent": USER_AGENT,
        "X-App-Id": credentials.appId,
        ...(token ? { "X-User-Auth-Token": token } : {}),
      },
    });
  }

  async selectSecret(token) {
    const credentials = await this.discoverCredentials();
    if (credentials.selectedSecret) return credentials.selectedSecret;
    for (const secret of credentials.secrets) {
      let response;
      try {
        response = await this.rawSignedTrackUrl(token, secret, 27, PROBE_TRACK);
      } catch {
        continue;
      }
      const payload = await response.json().catch(() => ({}));
      const invalidSignature =
        response.status === 400 &&
        /request_sig|signature/i.test(String(payload?.message || ""));
      if (!invalidSignature) {
        credentials.selectedSecret = secret;
        saveCredentialCache(this.dataDir, credentials);
        return secret;
      }
    }
    throw new QobuzError(502, "credentials_failed", "No se encontró una firma Qobuz válida");
  }

  async readJson(response, maxBytes = MAX_JSON_BYTES) {
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > maxBytes) {
      await response.body?.cancel();
      throw new QobuzError(502, "response_too_large", "Respuesta de Qobuz demasiado grande");
    }
    const body = await response.text();
    if (Buffer.byteLength(body, "utf8") > maxBytes) {
      throw new QobuzError(502, "response_too_large", "Respuesta de Qobuz demasiado grande");
    }
    try {
      return body ? JSON.parse(body) : {};
    } catch {
      throw new QobuzError(502, "invalid_json", "Qobuz devolvió JSON inválido");
    }
  }

  async apiRequest(token, endpoint, params = {}, options = {}) {
    const credentials = await this.discoverCredentials();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) query.set(key, String(value));
      }
      if (options.sign !== false) {
        const secret = await this.selectSecret(token);
        const timestamp = String(this.now() / 1000);
        const signature = canonicalFor(params, timestamp, secret);
        query.set("request_ts", timestamp);
        query.set("request_sig", signature);
        query.set("app_id", credentials.appId);
        if (token) query.set("user_auth_token", token);
      }
      const response = await this.fetch(
        `${API_BASE}/${String(endpoint).replace(/^\/+/, "")}${query.size ? `?${query}` : ""}`,
        {
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: {
            Accept: "application/json",
            "User-Agent": USER_AGENT,
            "X-App-Id": credentials.appId,
            ...(token ? { "X-User-Auth-Token": token } : {}),
          },
        },
      );
      const payload = await this.readJson(response);
      if (
        response.status === 400 &&
        options.sign !== false &&
        attempt === 0 &&
        /request_sig|signature/i.test(String(payload?.message || ""))
      ) {
        this.invalidateSecret();
        continue;
      }
      if (response.status === 401) {
        throw authRequired("Qobuz rechazó el token de usuario.");
      }
      if (response.status === 429) {
        throw new QobuzError(429, "rate_limited", "Qobuz limitó las peticiones");
      }
      if (response.status === 404) {
        throw new QobuzError(404, "not_available", "El recurso no está disponible en Qobuz");
      }
      if (!response.ok) {
        throw new QobuzError(
          502,
          "upstream_error",
          `Qobuz respondió HTTP ${response.status}`,
        );
      }
      return payload;
    }
    throw new QobuzError(502, "upstream_error", "No se pudo firmar la petición Qobuz");
  }

  async authStatus(token) {
    if (!token) {
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "token",
        state: "idle",
        error: "Modo invitado: catálogo. Conecta una cuenta Qobuz con suscripción activa para reproducir y descargar FLAC completo.",
      };
    }
    try {
      await this.apiRequest(token, "catalog/search", {
        query: "music",
        type: "tracks",
        limit: 1,
        offset: 0,
      });
      return {
        authenticated: true,
        libraryImportAvailable: false,
        method: "token",
        state: "connected",
      };
    } catch {
      return {
        authenticated: false,
        libraryImportAvailable: false,
        method: "token",
        state: "failed",
        error: "Qobuz rechazó el token de usuario.",
      };
    }
  }

  async search(token, queryValue, kindValue, pageValue) {
    const query = String(queryValue || "").trim();
    if (!query) throw invalid("La consulta no puede estar vacía");
    if (query.length > 256) throw invalid("La consulta es demasiado larga");
    const kind = String(kindValue || "all").toLowerCase();
    if (!["all", "track", "album", "artist", "playlist"].includes(kind)) {
      throw invalid("Tipo de búsqueda Qobuz no válido");
    }
    const page = normalizePage(pageValue);
    const offset = page * PAGE_SIZE;
    const kinds = kind === "all" ? ["track", "album", "artist", "playlist"] : [kind];
    const apiTypes = { track: "tracks", album: "albums", artist: "artists", playlist: "playlists" };
    const results = await Promise.allSettled(
      kinds.map((itemKind) =>
        this.apiRequest(token, "catalog/search", {
          query,
          type: apiTypes[itemKind],
          limit: PAGE_SIZE,
          offset,
        }),
      ),
    );
    const map = { track: mapTrack, album: mapAlbum, artist: mapArtist, playlist: mapPlaylist };
    const items = [];
    let nextPage = null;
    let succeeded = 0;
    let lastError = null;
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index];
      if (result.status === "rejected") {
        lastError = result.reason;
        continue;
      }
      succeeded += 1;
      const itemKind = kinds[index];
      const group = result.value?.[apiTypes[itemKind]];
      const rows = Array.isArray(group?.items) ? group.items : [];
      items.push(
        ...rows
          .map((row) =>
            itemKind === "track"
              ? mapTrack(row, undefined, { losslessAllowed: Boolean(token) })
              : map[itemKind](row),
          )
          .filter(Boolean),
      );
      if (Number(group?.total || 0) > offset + PAGE_SIZE) nextPage = page + 1;
    }
    if (succeeded === 0) throw lastError || new QobuzError(502, "upstream_error", "Qobuz no respondió");
    return nextPage ? { items, nextPage } : { items };
  }

  async getHome(token) {
    const types = [
      ["new-releases", "Novedades"],
      ["press-awards", "Premios de la prensa"],
      ["editor-picks", "Selección editorial"],
    ];
    const results = await Promise.allSettled(
      types.map(([type]) =>
        this.apiRequest(token, "album/getFeatured", { type, limit: 20 }),
      ),
    );
    const shelves = [];
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index];
      if (result.status !== "fulfilled") continue;
      const rows = result.value?.albums?.items || [];
      const items = rows.map((album) => mapAlbum(album)).filter(Boolean);
      if (items.length === 0) continue;
      shelves.push({
        id: `qobuz-${types[index][0]}`,
        title: types[index][1],
        items,
      });
    }
    return { shelves };
  }

  async fetchTracks(token, endpoint, params, maxPages, maxItems) {
    const items = [];
    let offset = 0;
    let incomplete = false;
    for (let page = 0; page < maxPages && items.length < maxItems; page += 1) {
      const data = await this.apiRequest(token, endpoint, {
        ...params,
        extra: "tracks",
        limit: TRACK_PAGE_SIZE,
        offset,
      });
      const rows = data?.tracks?.items || [];
      items.push(...rows);
      offset += rows.length;
      const total = Number(data?.tracks?.total || items.length);
      if (rows.length === 0 || offset >= total) break;
      if (page + 1 >= maxPages) incomplete = true;
    }
    return { items: items.slice(0, maxItems), incomplete };
  }

  async getAlbum(token, remoteId) {
    const id = requireId(remoteId, "álbum");
    try {
      const base = await this.apiRequest(token, "album/get", { album_id: id });
      const result = await this.fetchTracks(token, "album/get", { album_id: id }, 10, 1000);
      return {
        album: { ...mapAlbum(base), remoteId: id },
        tracks: result.items
          .map((track) =>
            mapTrack(track, base, { losslessAllowed: Boolean(token) }),
          )
          .filter(Boolean),
      };
    } catch (error) {
      try {
        return await this.getGuestAlbum(token, id);
      } catch {
        throw error;
      }
    }
  }

  async getGuestAlbum(token, id) {
    const response = await this.fetch(
      `https://flacdownloader.com/api/qobuz/album/${encodeURIComponent(id)}`,
      {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      },
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error("Álbum Qobuz no disponible");
    }
    const data = await this.readJson(response);
    const album = data?.album || {};
    const year = Number(album.year || String(album.date || "").slice(0, 4));
    return {
      album: {
        kind: "album",
        remoteId: id,
        title: text(album.title),
        artists: text(album.artist) ? [text(album.artist)] : [],
        ...(Number.isFinite(year) && year > 0 ? { year: year | 0 } : {}),
        ...(imageUrl(text(album.cover)) ? { artworkUrl: text(album.cover) } : {}),
      },
      tracks: (Array.isArray(data?.tracks) ? data.tracks : [])
        .map((track) => {
          const trackId = String(track?.id ?? "").trim();
          if (!/^\d+$/.test(trackId)) return null;
          return {
            kind: "track",
            remoteId: trackId,
            title: text(track.title),
            artists: text(track.artist) ? [text(track.artist)] : [],
            album: text(track.album || album.title),
            durationMs: Math.max(0, Number(track.durationMs || 0)),
            lossless: Boolean(token) && Number(track.bitDepth || 0) >= 16,
            ...(imageUrl(text(track.cover || album.cover))
              ? { artworkUrl: text(track.cover || album.cover) }
              : {}),
          };
        })
        .filter(Boolean),
    };
  }

  async getPlaylist(token, remoteId) {
    const id = requireId(remoteId, "lista");
    const base = await this.apiRequest(token, "playlist/get", { playlist_id: id });
    const result = await this.fetchTracks(token, "playlist/get", { playlist_id: id }, 20, 2000);
    return {
      playlist: mapPlaylist(base),
      tracks: result.items
        .map((track) =>
          mapTrack(track, undefined, { losslessAllowed: Boolean(token) }),
        )
        .filter(Boolean),
      incomplete: result.incomplete,
    };
  }

  async getArtist(token, remoteId) {
    const id = requireId(remoteId, "artista");
    const base = await this.apiRequest(token, "artist/get", {
      artist_id: id,
      extra: "albums",
      limit: 100,
      offset: 0,
    });
    const artist = mapArtist(base);
    let tracks = [];
    try {
      const search = await this.apiRequest(token, "catalog/search", {
        query: text(base?.name),
        type: "tracks",
        limit: 50,
        offset: 0,
      });
      tracks = (search?.tracks?.items || [])
        .filter((track) => String(track?.performer?.id || "") === id || !track?.performer?.id)
        .map((track) =>
          mapTrack(track, undefined, { losslessAllowed: Boolean(token) }),
        )
        .filter(Boolean)
        .slice(0, 25);
    } catch {
      tracks = [];
    }
    return {
      artist,
      description: text(base?.biography?.content) || undefined,
      tracks,
      albums: (base?.albums?.items || []).map((album) => mapAlbum(album)).filter(Boolean),
      playlists: [],
      similarArtists: [],
      radioId: id,
    };
  }

  async relatedQuery(token, seed, offset) {
    const query = text(seed);
    if (!query) return { tracks: [] };
    const data = await this.apiRequest(token, "catalog/search", {
      query,
      type: "tracks",
      limit: PAGE_SIZE,
      offset,
    });
    const response = {
      tracks: (data?.tracks?.items || [])
        .map((track) =>
          mapTrack(track, undefined, { losslessAllowed: Boolean(token) }),
        )
        .filter(Boolean),
    };
    if (Number(data?.tracks?.total || 0) > offset + PAGE_SIZE) {
      response.nextPage = Math.floor(offset / PAGE_SIZE) + 1;
    }
    return response;
  }

  async getRadio(token, kindValue, remoteId, pageValue) {
    const kind = String(kindValue || "").toLowerCase();
    if (!["track", "artist", "playlist"].includes(kind)) {
      throw invalid("Radio Qobuz sólo admite track, artist o playlist");
    }
    const id = requireId(remoteId, "radio");
    const page = normalizePage(pageValue);
    let seed = id;
    if (kind === "track") {
      const track = await this.apiRequest(token, "track/get", { track_id: id });
      seed = `${text(track?.title)} ${text(track?.performer?.name)}`;
    } else if (kind === "artist") {
      const artist = await this.apiRequest(token, "artist/get", { artist_id: id });
      seed = text(artist?.name);
    } else {
      const playlist = await this.apiRequest(token, "playlist/get", { playlist_id: id });
      seed = text(playlist?.name);
    }
    return this.relatedQuery(token, seed, page * PAGE_SIZE);
  }

  async getRelated(token, remoteId) {
    const id = requireId(remoteId, "pista");
    const track = await this.apiRequest(token, "track/get", { track_id: id });
    const seed = `${text(track?.title)} ${text(track?.performer?.name)}`;
    const data = await this.apiRequest(token, "catalog/search", {
      query: seed,
      type: "tracks",
      limit: 50,
      offset: 0,
    });
    return {
      tracks: (data?.tracks?.items || [])
        .map((item) =>
          mapTrack(item, undefined, { losslessAllowed: Boolean(token) }),
        )
        .filter(Boolean),
      otherVersions: [],
      albums: track?.album ? [mapAlbum(track.album)].filter(Boolean) : [],
      artists: [],
      playlists: [],
    };
  }

  async resolveTrack(token, remoteId, quality) {
    const id = requireId(remoteId, "pista");
    if (!token) {
      throw authRequired(
        "Conecta una cuenta Qobuz con suscripción activa para reproducir audio completo.",
      );
    }
    const qualities =
      String(quality || "").toLowerCase() === "lossless"
        ? [6, 7, 27, 5]
        : [5];
    let sawSample = false;
    for (const formatId of qualities) {
      try {
        const data = await this.apiRequest(
          token,
          "track/getFileUrl",
          { format_id: formatId, track_id: id, intent: "stream" },
          { sign: true },
        );
        const url = text(data?.url);
        if (!url) continue;
        if (data?.sample === true) {
          sawSample = true;
          continue;
        }
        const mime =
          data?.mime_type === "audio/flac" ? "audio/flac" : "audio/mpeg";
        const bitDepth = Number(data?.bit_depth || 16);
        const sampleRate = Number(data?.sampling_rate || 44.1) * 1000;
        return {
          trackId: id,
          parts: [url],
          mime,
          bitrate: mime === "audio/flac"
            ? Math.round((sampleRate * bitDepth * 2) / 1000)
            : formatId === 5
              ? 320
              : 128,
          expiresAt: new Date(this.now() + 20 * 60 * 1000).toISOString(),
        };
      } catch (error) {
        if (error instanceof QobuzError && error.status === 401) throw error;
      }
    }
    if (sawSample) {
      throw new QobuzError(
        403,
        "subscription_required",
        "La cuenta Qobuz no tiene una suscripción activa para audio completo.",
      );
    }
    throw new QobuzError(404, "not_available", "Qobuz no ofreció una fuente para esta pista");
  }
}
