"use strict";

const blessed = require("blessed");
const contrib = require("blessed-contrib");

// Cyberpunk color palette
const C = {
  bg: "#0a0e17",
  fg: "#00ff9c",
  fg2: "#00d4ff",
  accent: "#ff3366",
  warn: "#ffaa00",
  dim: "#3a4558",
  panel: "#0f1923",
  border: "#1a3a4a",
  highlight: "#00ffc8",
  text: "#a0b4c8",
};

module.exports = function initTUI(queue) {
  const screen = blessed.screen({
    title: "⚛ AgentQueue",
    smartCSR: true,
    fullUnicode: true,
  });

  screen.style = { bg: C.bg, fg: C.fg };

  // ── Layout grid ─────────────────────────────────────────
  const grid = new contrib.grid({ rows: 4, cols: 4, screen });

  // ── RPM sparkline ────────────────────────────────────────
  const rpmChart = grid.set(0, 0, 1, 2, contrib.bar, {
    label: " ⚡ RPM ",
    barWidth: 4,
    barSpacing: 2,
    maxHeight: 40,
    barBg: { 0: C.fg2 },
    barFg: { 0: C.fg2 },
    border: { type: "line", fg: C.border },
    style: { bg: C.panel, label: { fg: C.fg, bold: true }, border: { fg: C.border } },
  });

  // ── Latency histogram ──────────────────────────────────
  const latencyChart = grid.set(0, 2, 1, 2, contrib.bar, {
    label: " ⏱ Latency (ms) ",
    barWidth: 6,
    barSpacing: 2,
    maxHeight: 100,
    barBg: { 0: C.fg },
    barFg: { 0: C.fg },
    border: { type: "line", fg: C.border },
    style: { bg: C.panel, label: { fg: C.highlight, bold: true }, border: { fg: C.border } },
  });

  // ── Stats box ────────────────────────────────────────────
  const statsBox = grid.set(1, 0, 1, 2, blessed.box, {
    label: " 📊 Stats ",
    tags: true,
    border: { type: "line" },
    style: { bg: C.panel, label: { fg: C.warn, bold: true }, border: { fg: C.border } },
  });

  // ── Alerts ──────────────────────────────────────────────
  const alertsList = grid.set(1, 2, 1, 2, blessed.log, {
    label: " 🚨 Alerts ",
    tags: true,
    border: { type: "line" },
    style: { bg: C.panel, label: { fg: C.accent, bold: true }, border: { fg: C.accent } },
    scrollback: 50,
  });

  // ── Request history ─────────────────────────────────────
  const historyTable = grid.set(2, 0, 2, 4, contrib.table, {
    label: " 🔍 Request History ",
    keys: true,
    vi: true,
    browsable: true,
    columnWidth: [10, 7, 30, 8, 10, 10],
    border: { type: "line" },
    style: {
      bg: C.panel,
      label: { fg: C.fg2, bold: true },
      border: { fg: C.border },
      header: { fg: C.fg, bold: true },
      cell: { fg: C.text },
    },
  });

  // ── Key bindings ────────────────────────────────────────
  screen.key(["escape", "q", "C-c"], () => process.exit(0));
  screen.key(["r"], () => { /* refresh – handled by interval */ });

  // ── Render loop ─────────────────────────────────────────
  const refreshInterval = setInterval(() => {
    try {
      const s = queue.getStatus();

      // RPM chart (last 30 samples = 30s)
      const samples = s.rpmSamples.slice(-30);
      rpmChart.setData({
        titles: samples.map((_, i) => `${30 - i}s`),
        data: samples,
      });
      rpmChart.setLabel(` ⚡ RPM: ${s.currentRPM}/${s.rpmLimit} `);

      // Latency histogram
      const recent = s.history.filter(h => h.statusCode > 0);
      if (recent.length > 0) {
        const buckets = ["0-200", "200-500", "500-1k", "1k-2k", "2k-5k", "5k-10k", "10k+"];
        const boundaries = [0, 200, 500, 1000, 2000, 5000, 10000, Infinity];
        const counts = boundaries.slice(0, -1).map((_, i) =>
          recent.filter(h => h.latencyMs >= boundaries[i] && h.latencyMs < boundaries[i + 1]).length
        );
        latencyChart.setData({ titles: buckets, data: counts });
      }

      // Stats
      const uptime = process.uptime();
      const uptimeStr = uptime >= 3600 ? `${(uptime / 3600).toFixed(1)}h` : uptime >= 60 ? `${(uptime / 60).toFixed(1)}m` : `${uptime.toFixed(0)}s`;
      statsBox.setContent(
        `{center}${C.fg}Sent:{/}${C.fg2} ${s.stats.sent}  ${C.fg}Queued:{/}${C.fg2} ${s.stats.queued}  ${C.fg}Queue:{/}${C.fg2} ${s.queueLength}  ${C.fg}Active:{/}${C.fg2} ${s.activeCount}{/}\n` +
        `{center}${C.fg}429s:{/}${s.stats.rejected429 > 0 ? C.accent : C.fg2} ${s.stats.rejected429}{/}  ${C.fg}Backoff:{/}${s.currentInterval > s.minInterval ? C.accent : C.fg2} ${s.currentInterval}ms{/}  ${C.fg}RPM Throttle:{/}${C.fg2} ${s.stats.rpmThrottled}{/}\n` +
        `{center}${C.fg}Avg:{/}${C.fg2} ${s.latency.avg}ms{/}  ${C.fg}P50:{/}${C.fg2} ${s.latency.p50}ms{/}  ${C.fg}P95:{/}${C.warn} ${s.latency.p95}ms{/}  ${C.fg}Up:{/}${C.highlight} ${uptimeStr}{/}\n` +
        `{center}${C.dim}Interval: ${s.minInterval}ms  Jitter: ${s.jitter}ms  Concurrent: ${s.maxConcurrent}{/}{/}`
      );

      // Alerts
      for (const a of s.alerts.slice(-3)) {
        const t = new Date(a.time).toLocaleTimeString();
        const color = a.type.includes("429") ? C.accent : a.type === "TIMEOUT" ? C.warn : C.fg2;
        alertsList.log(`{${color}}[${t}] ${a.type}: ${a.message}{/}`);
      }

      // History table
      const historyRows = s.history.slice(-50).reverse().map(h => {
        const t = new Date(h.time).toLocaleTimeString();
        const statusColor = h.statusCode >= 400 ? C.accent : h.statusCode >= 300 ? C.warn : C.fg2;
        return [t, h.method, h.path.slice(0, 28), `{${statusColor}}${h.statusCode}{/}`, `${h.latencyMs}ms`];
      });
      historyTable.setData({
        headers: ["Time", "Method", "Path", "Status", "Latency"],
        data: historyRows.length ? historyRows : [["--", "--", "--", "--", "--"]],
      });

      screen.render();
    } catch (_) { /* ignore render errors during shutdown */ }
  }, 1000);

  // cleanup
  process.on("exit", () => clearInterval(refreshInterval));

  screen.render();
};
