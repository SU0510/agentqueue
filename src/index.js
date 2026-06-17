"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const RequestQueue = require("./queue");

// ── Config ──────────────────────────────────────────────
const configPath = process.env.AQ_CONFIG || path.join(__dirname, "..", "config.json");
const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));

const LISTEN_PORT = config.LISTEN_PORT || 3456;
const TARGET_HOST = config.TARGET_HOST || "127.0.0.1";
const TARGET_PORT = config.TARGET_PORT || 3457;
const STATUS_PORT = config.STATUS_PORT || 3458;
const TUI_ENABLED = config.TUI !== false;

const queue = new RequestQueue(config);

// ── Proxy handler ───────────────────────────────────────
function proxyRequest(clientReq, clientRes) {
  const startedAt = Date.now();

  const meta = { method: clientReq.method, path: clientReq.url };

  const handleRequest = () =>
    new Promise((resolve, reject) => {
      handleRequest.meta = meta;
      const bodyChunks = [];
      clientReq.on("data", (chunk) => bodyChunks.push(chunk));
      clientReq.on("end", () => {
        const body = Buffer.concat(bodyChunks);
        const waitMs = Date.now() - startedAt;

        const options = {
          hostname: TARGET_HOST,
          port: TARGET_PORT,
          path: clientReq.url,
          method: clientReq.method,
          headers: { ...clientReq.headers, "x-forwarded-for": "127.0.0.1" },
        };
        delete options.headers.host;

        const proxyReq = http.request(options, (proxyRes) => {
          const statusCode = proxyRes.statusCode;
          const ttfb = Date.now() - startedAt;

          if (statusCode === 429) {
            queue._addAlert("429-UPSTREAM", `${meta.method} ${meta.path} → 429`);
          }

          console.log(
            `[proxy] ${meta.method} ${meta.path} → ${statusCode} | wait=${waitMs}ms ttfb=${ttfb}ms`
          );

          clientRes.writeHead(statusCode, proxyRes.headers);

          let bodySent = 0;
          proxyRes.on("data", (chunk) => { bodySent += chunk.length; });

          if (statusCode === 429) {
            resolve({ statusCode: 429, durationMs: ttfb - waitMs });
          }

          proxyRes.pipe(clientRes);
          proxyRes.on("error", reject);
          proxyRes.on("end", () => {
            const totalMs = Date.now() - startedAt;
            if (statusCode !== 429) {
              resolve({ statusCode, durationMs: totalMs });
            }
          });
        });

        proxyReq.on("error", (err) => {
          if (!clientRes.headersSent) {
            clientRes.writeHead(502, { "Content-Type": "application/json" });
            clientRes.end(JSON.stringify({ error: "Bad Gateway", message: err.message }));
          }
          reject(err);
        });

        proxyReq.write(body);
        proxyReq.end();
      });

      clientReq.on("error", reject);
    });

  queue.enqueue(handleRequest).catch((err) => {
    if (!clientRes.headersSent) {
      clientRes.writeHead(err.statusCode || 500, { "Content-Type": "application/json" });
      clientRes.end(JSON.stringify({ error: err.message }));
    }
  });
}

// ── Main proxy server ───────────────────────────────────
const server = http.createServer(proxyRequest);
server.listen(LISTEN_PORT, () => {
  console.log(`[agentqueue] proxy :${LISTEN_PORT} → ${TARGET_HOST}:${TARGET_PORT}`);
  console.log(`[agentqueue] interval=${config.MIN_INTERVAL_MS}ms rpm=${config.RPM_LIMIT}/${config.RPM_WINDOW_MS/1000}s concurrent=${config.MAX_CONCURRENT}`);
});

server.on("error", (err) => {
  console.error(`[agentqueue] server error:`, err.message);
  process.exit(1);
});

// ── Status / API server ─────────────────────────────────
const statusServer = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${STATUS_PORT}`);

  // CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  if (url.pathname === "/config" && req.method === "POST") {
    // Dynamic config: POST /config {"key": "rpmLimit", "value": 20}
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      try {
        const { key, value } = JSON.parse(Buffer.concat(chunks).toString());
        const result = queue.setConfig(key, value);
        res.writeHead(result.ok ? 200 : 400, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid JSON" }));
      }
    });
    return;
  }

  // Default: status
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(queue.getStatus(), null, 2));
});
statusServer.listen(STATUS_PORT, () => {
  console.log(`[agentqueue] status/api on :${STATUS_PORT}/`);
});

// ── TUI ──────────────────────────────────────────────────
if (TUI_ENABLED && process.stdout.isTTY) {
  try {
    require("./tui")(queue);
  } catch (e) {
    console.warn("[agentqueue] TUI failed to start:", e.message);
  }
}

// ── Graceful shutdown ───────────────────────────────────
function shutdown() {
  console.log("[agentqueue] shutting down…");
  queue.destroy();
  server.close();
  statusServer.close();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
