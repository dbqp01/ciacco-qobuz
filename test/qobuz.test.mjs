import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ensureDataDir,
  saveCredentialCache,
} from "../src/config.mjs";
import {
  QobuzClient,
  extractQobuzCredentials,
  mapAlbum,
  mapPlaylist,
  mapTrack,
} from "../src/qobuz.mjs";
import { StreamRegistry } from "../src/streams.mjs";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test("extracts appId and a decodable client secret from the Qobuz bundle shape", () => {
  const secret = "s".repeat(32);
  const raw = Buffer.from(secret).toString("base64") + "A".repeat(44);
  const seed = raw.slice(0, 16);
  const info = raw.slice(16, 32);
  const extras = raw.slice(32);
  const bundle =
    `x.initialSeed("${seed}",window.utimezone.madrid);` +
    `name:"app/Madrid",info:"${info}",extras:"${extras}";` +
    `production:{api:{appId:"123456789",appSecret:"${"b".repeat(32)}"`;
  const login = '<script src="/resources/8.4.0-b025/bundle.js"></script>';
  const extracted = extractQobuzCredentials(login, bundle);
  assert.equal(extracted.appId, "123456789");
  assert.equal(extracted.bundlePath, "/resources/8.4.0-b025/bundle.js");
  assert.ok(extracted.secrets.includes(secret));
});

test("maps Qobuz catalog shapes and supports unsigned search", async () => {
  assert.deepEqual(
    mapTrack({
      id: 19512574,
      title: "One More Time",
      duration: 320,
      maximum_bit_depth: 24,
      performer: { id: 1, name: "Daft Punk" },
      album: { id: 2, title: "Discovery", image: { large: "https://static.qobuz.com/a.jpg" } },
    }),
    {
      kind: "track",
      remoteId: "19512574",
      title: "One More Time",
      artists: ["Daft Punk"],
      album: "Discovery",
      durationMs: 320000,
      lossless: true,
      artworkUrl: "https://static.qobuz.com/a.jpg",
    },
  );
  assert.equal(mapAlbum({ id: 2, title: "Discovery", artist: { name: "Daft Punk" } }).title, "Discovery");
  assert.equal(mapPlaylist({ id: 3, name: "Hits", tracks_count: 12 }).trackCount, 12);

  const temp = ensureDataDir(fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-qobuz-search-")));
  try {
    saveCredentialCache(temp, {
      appId: "123456789",
      secrets: ["secret"],
      selectedSecret: "secret",
      expiresAt: Date.now() + 3_600_000,
    });
    const client = new QobuzClient({
      dataDir: temp,
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("catalog/search")) {
          assert.equal(url.searchParams.get("offset"), "25");
          assert.equal(url.searchParams.get("type"), "tracks");
          return json({
            tracks: {
              total: 60,
              items: [
                {
                  id: 19512574,
                  title: "One More Time",
                  duration: 320,
                  maximum_bit_depth: 24,
                  performer: { name: "Daft Punk" },
                  album: { title: "Discovery" },
                },
              ],
            },
          });
        }
        throw new Error(`URL inesperada: ${input}`);
      },
    });
    const result = await client.search("token", "daft punk", "track", 1);
    assert.equal(result.nextPage, 2);
    assert.equal(result.items[0].title, "One More Time");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("signed track/getFileUrl resolves FLAC and computes the signature", async () => {
  const temp = ensureDataDir(fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-qobuz-signed-")));
  try {
    saveCredentialCache(temp, {
      appId: "123456789",
      secrets: ["secret"],
      selectedSecret: "secret",
      expiresAt: Date.now() + 3_600_000,
    });
    const client = new QobuzClient({
      dataDir: temp,
      now: () => 1_700_000_000_000,
      fetch: async (input) => {
        const url = new URL(String(input));
        if (!url.pathname.endsWith("track/getFileUrl")) throw new Error(String(input));
        const timestamp = url.searchParams.get("request_ts");
        const unsigned = "trackgetFileUrl" +
          "format_id6" + "intentstream" + "track_id19512574" +
          timestamp + "secret";
        const expected = createHash("md5").update(unsigned).digest("hex");
        assert.equal(url.searchParams.get("request_sig"), expected);
        return json({
          url: "https://mcdn.qobuz.com/track.flac",
          mime_type: "audio/flac",
          sampling_rate: 44.1,
          bit_depth: 16,
        });
      },
    });
    const resolved = await client.resolveTrack("token", "19512574", "lossless");
    assert.equal(resolved.parts[0], "https://mcdn.qobuz.com/track.flac");
    assert.equal(resolved.mime, "audio/flac");
    assert.equal(resolved.bitrate, 1411);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("a 30-second Qobuz sample is rejected instead of returned as full audio", async () => {
  const temp = ensureDataDir(fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-qobuz-sample-")));
  try {
    saveCredentialCache(temp, {
      appId: "123456789",
      secrets: ["secret"],
      selectedSecret: "secret",
      expiresAt: Date.now() + 3_600_000,
    });
    const client = new QobuzClient({
      dataDir: temp,
      fetch: async () =>
        json({
          url: "https://mcdn.qobuz.com/sample.mp3",
          mime_type: "audio/mpeg",
          sample: true,
          sampling_rate: 44.1,
          bit_depth: 16,
        }),
    });
    await assert.rejects(
      () => client.resolveTrack("token", "19512574", "lossless"),
      (error) => error.status === 403 && error.code === "subscription_required",
    );
    await assert.rejects(
      () => client.resolveTrack(null, "19512574", "lossless"),
      (error) => error.status === 401,
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("Qobuz single-part proxy preserves ranges", async (context) => {
  const data = Buffer.from(Array.from({ length: 9000 }, (_, index) => index & 0xff));
  const upstream = http.createServer((request, response) => {
    const match = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || "");
    const start = match ? Number(match[1]) : 0;
    const end = match?.[2] ? Math.min(Number(match[2]), data.length - 1) : data.length - 1;
    response.writeHead(match ? 206 : 200, {
      "Content-Type": "audio/flac",
      "Content-Length": String(end - start + 1),
      ...(match ? { "Content-Range": `bytes ${start}-${end}/${data.length}` } : {}),
    });
    response.end(data.subarray(start, end + 1));
  });
  await listen(upstream);
  context.after(() => close(upstream));
  const { port } = upstream.address();
  const client = {
    async resolveTrack(token, id) {
      assert.equal(token, "token");
      assert.equal(id, "19512574");
      return {
        trackId: id,
        parts: [`http://127.0.0.1:${port}/track.flac`],
        mime: "audio/flac",
        bitrate: 1411,
      };
    },
  };
  const registry = new StreamRegistry({
    client,
    origin: "http://127.0.0.1:7399",
    allowLocalAudio: true,
  });
  const resolved = await registry.resolve("19512574", "lossless", "token");
  const host = http.createServer(async (request, response) => {
    const selected = registry.get(
      new URL(request.url, "http://127.0.0.1").pathname.split("/").at(-1),
      String(request.headers.authorization || "").replace(/^Bearer\s+/i, ""),
    );
    await registry.serve(request, response, selected);
  });
  await listen(host);
  try {
    const response = await fetch(
      resolved.url.replace("7399", String(host.address().port)),
      {
        headers: {
          Authorization: resolved.headers.Authorization,
          Range: "bytes=1500-3500",
        },
      },
    );
    assert.equal(response.status, 206);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), data.subarray(1500, 3501));
  } finally {
    await close(host);
  }
});
