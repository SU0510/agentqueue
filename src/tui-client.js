"use strict";

const blessed = require("blessed");
const contrib = require("blessed-contrib");
const http = require("node:http");

const STATUS_URL = process.env.AQ_STATUS_URL || "http://127.0.0.1:3458";
const THEME = (process.env.AQ_THEME || "light").toLowerCase();

function hex2rgb(h) {
  const r = parseInt(h.slice(1, 3), 16);
  const g = parseInt(h.slice(3, 5), 16);
  const b = parseInt(h.slice(5, 7), 16);
  return [r, g, b];
}

// ── Light theme ────────────────────────────────────────────────
const LIGHT = {
  bg: "#f8f9fb", panel: "#ffffff", border: "#c5cdd8",
  fg: "#1a202c", fg2: "#2b6cb0", accent: "#c53030",
  warn: "#b7791f", dim: "#718096", highlight: "#276749",
  label: "#2b6cb0", text: "#2d3748", bar: "#3182ce",
  barAlt: "#38a169", headerBg: "#edf2f7",
  // RGB variants for bar canvas (drawille uses [R,G,B] arrays)
  rgb: {
    fg: [26, 32, 44], bar: [49, 130, 206], barAlt: [56, 161, 105],
  },
};

// ── Dark theme ──────────────────────────────────────────────────
const DARK = {
  bg: "#0a0e17", panel: "#0f1923", border: "#1a3a4a",
  fg: "#00ff9c", fg2: "#00d4ff", accent: "#ff3366",
  warn: "#ffaa00", dim: "#3a4558", highlight: "#00ffc8",
  label: "#00d4ff", text: "#a0b4c8", bar: "#00d4ff",
  barAlt: "#00ff9c", headerBg: "#131d2a",
  rgb: {
    fg: [0, 255, 156], bar: [0, 212, 255], barAlt: [0, 255, 156],
  },
};

const C = THEME === "dark" ? DARK : LIGHT;

function fetchStatus() {
  return new Promise((resolve, reject) => {
    http.get(`${STATUS_URL}/`, (res) => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
        catch (e) { reject(e); }
      });
    }).on("error", reject);
  });
}

function formatMs(ms) {
  if (!ms || ms === 0) return "—";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

async function main() {
  const screen = blessed.screen({
    title: "⚛ AgentQueue",
    smartCSR: true,
    fullUnicode: true,
  });
  screen.style = { bg: C.bg, fg: C.fg };

  const grid = new contrib.grid({ rows: 12, cols: 12, screen });

  // ── RPM chart ───────────────────────────────────────
  const rpmChart = grid.set(0, 0, 3, 6, contrib.bar, {
    label: " ⚡ RPM ",
    barWidth: 3, barSpacing: 1, maxHeight: 40,
    labelColor: C.rgb.fg,
    barBg: { 0: C.bar }, barFg: { 0: C.bar },
    barFgColor: C.rgb.bar,
    border: { type: "line" },
    style: { bg: C.panel, fg: C.fg, baseline: C.fg,
      label: { fg: C.label, bold: true }, border: { fg: C.border } },
  });

  // ── Latency histogram ──────────────────────────────
  const latencyChart = grid.set(0, 6, 3, 6, contrib.bar, {
    label: " ⏱ Latency ",
    barWidth: 5, barSpacing: 1, maxHeight: 100,
    labelColor: C.rgb.fg,
    barBg: { 0: C.barAlt }, barFg: { 0: C.barAlt },
    barFgColor: C.rgb.barAlt,
    border: { type: "line" },
    style: { bg: C.panel, fg: C.fg, baseline: C.fg,
      label: { fg: C.highlight, bold: true }, border: { fg: C.border } },
  });

  // ── Stats box ───────────────────────────────────────
  const statsBox = grid.set(3, 0, 3, 6, blessed.box, {
    label: " 📊 Stats ",
    tags: true, border: { type: "line" },
    style: { bg: C.panel, label: { fg: C.warn, bold: true }, border: { fg: C.border } },
  });

  // ── Alerts ──────────────────────────────────────────
  const alertsList = grid.set(3, 6, 3, 6, blessed.log, {
    label: " 🚨 Alerts ",
    tags: true, border: { type: "line" },
    style: { bg: C.panel, label: { fg: C.accent, bold: true }, border: { fg: C.accent } },
    scrollback: 50,
  });

  // ── Request history ─────────────────────────────────
  const historyTable = grid.set(6, 0, 6, 12, contrib.table, {
    label: " 🔍 Request History ",
    interactive: false,
    keys: false,
    vi: false,
    columnWidth: [10, 6, 32, 8, 10, 8],
    border: { type: "line" },
    style: {
      bg: C.panel, label: { fg: C.label, bold: true }, border: { fg: C.border },
      header: { fg: C.fg, bold: true, bg: C.headerBg },
      cell: { fg: C.text },
    },
  });

  // ── Key bindings ────────────────────────────────────
  screen.key(["escape", "q", "C-c"], () => { clearInterval(refreshInterval); process.exit(0); });

  let lastAlertTime = 0;

  // ── Render loop ────────────────────────────────────
  const refreshInterval = setInterval(async () => {
    try {
      const s = await fetchStatus();

      // RPM chart
      const samples = s.rpmSamples.slice(-30);
      rpmChart.setData({
        titles: samples.map((_, i) => `${30 - i}`),
        data: samples,
      });
      rpmChart.setLabel(` ⚡ RPM: ${s.currentRPM}/${s.rpmLimit} `);

      // Latency
      const recent = s.history.filter(h => h.statusCode > 0);
      if (recent.length > 0) {
        const buckets = ["<200", "200-500", "500-1k", "1-2k", "2-5k", "5-10k", ">10k"];
        const bounds = [0, 200, 500, 1000, 2000, 5000, 10000, Infinity];
        const counts = bounds.slice(0, -1).map((_, i) =>
          recent.filter(h => h.latencyMs >= bounds[i] && h.latencyMs < bounds[i + 1]).length
        );
        latencyChart.setData({ titles: buckets, data: counts });
      }

      // Stats
      const uptime = process.uptime();
      const uh = Math.floor(uptime / 3600);
      const um = Math.floor((uptime % 3600) / 60);
      const us = Math.floor(uptime % 60);
      const uptimeStr = uh > 0 ? `${uh}h${um}m` : um > 0 ? `${um}m${us}s` : `${us}s`;
      statsBox.setContent(
        `{center}{bold}{${C.fg}}Sent:{/}{/${C.fg}} {bold}{${C.fg2}}${s.stats.sent}{/}{/${C.fg2}}  ` +
        `{bold}{${C.fg}}Queued:{/}{/${C.fg}} {bold}{${C.fg2}}${s.stats.queued}{/}{/${C.fg2}}  ` +
        `{bold}{${C.fg}}Queue:{/}{/${C.fg}} {bold}{${C.fg2}}${s.queueLength}{/}{/${C.fg2}}  ` +
        `{bold}{${C.fg}}Active:{/}{/${C.fg}} {bold}{${C.fg2}}${s.activeCount}{/}{/${C.fg2}}{/}\n\n` +
        `{center}{bold}{${C.fg}}429s:{/}{/${C.fg}} {bold}{${s.stats.rejected429 > 0 ? C.accent : C.fg2}}${s.stats.rejected429}{/}  ` +
        `{bold}{${C.fg}}Backoff:{/}{/${C.fg}} {bold}{${s.currentInterval > s.minInterval ? C.accent : C.fg2}}${s.currentInterval}ms{/}  ` +
        `{bold}{${C.fg}}RPM Wait:{/}{/${C.fg}} {bold}{${C.fg2}}${s.stats.rpmThrottled}{/}{/${C.fg2}}{/}\n\n` +
        `{center}{bold}{${C.fg}}Avg:{/}{/${C.fg}} {bold}{${C.fg2}}${formatMs(s.latency.avg)}{/}{/${C.fg2}}  ` +
        `{bold}{${C.fg}}P50:{/}{/${C.fg}} {bold}{${C.fg2}}${formatMs(s.latency.p50)}{/}{/${C.fg2}}  ` +
        `{bold}{${C.fg}}P95:{/}{/${C.fg}} {bold}{${C.warn}}${formatMs(s.latency.p95)}{/}{/${C.warn}}  ` +
        `{bold}{${C.fg}}Up:{/}{/${C.fg}} {bold}{${C.highlight}}${uptimeStr}{/}{/${C.highlight}}{/}`
      );

      // Alerts
      const newAlerts = s.alerts.filter(a => a.time > lastAlertTime);
      for (const a of newAlerts) {
        const t = new Date(a.time).toLocaleTimeString();
        const color = a.type.includes("429") ? C.accent : a.type === "TIMEOUT" ? C.warn : C.fg2;
        alertsList.log(`{${color}}[${t}] ${a.type}: ${a.message}{/}`);
      }
      if (s.alerts.length > 0) lastAlertTime = s.alerts[s.alerts.length - 1].time;

      // History table
      const rows = s.history.slice(-50).reverse().map(h => {
        const t = new Date(h.time).toLocaleTimeString();
        const sc = h.statusCode >= 400 ? C.accent : h.statusCode >= 300 ? C.warn : C.fg2;
        return [t, h.method, h.path.slice(0, 30), `{${sc}}${h.statusCode}{/}`, formatMs(h.latencyMs), `${h.waitMs || 0}ms`];
      });
      historyTable.setData({
        headers: ["Time", "Method", "Path", "Status", "Latency", "Wait"],
        data: rows.length ? rows : [["—", "—", "—", "—", "—", "—"]],
      });

      screen.render();
    } catch (_) {}
  }, 1000);

  screen.render();
}

main().catch(e => { console.error(e); process.exit(1); });
