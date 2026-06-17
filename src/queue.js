"use strict";

class RequestQueue {
  constructor(config) {
    this.minInterval = config.MIN_INTERVAL_MS || 2000;
    this.jitter = config.JITTER_MS || 500;
    this.maxConcurrent = config.MAX_CONCURRENT || 1;
    this.queueTimeout = config.QUEUE_TIMEOUT_MS || 120000;

    // RPM sliding window
    this.rpmLimit = config.RPM_LIMIT || 28;
    this.rpmWindowMs = config.RPM_WINDOW_MS || 60000;
    this.requestTimestamps = [];

    // Backoff
    this.backoff = config.BACKOFF || {};
    this.backoffEnabled = this.backoff.enabled !== false;
    this.backoffFactor = this.backoff.factor || 2;
    this.backoffMaxInterval = this.backoff.max_interval_ms || 30000;
    this.backoffRecoverMs = this.backoff.recover_ms || 30000;

    // State
    this.queue = [];
    this.activeCount = 0;
    this.lastSentTime = 0;
    this.currentInterval = this.minInterval;
    this.last429Time = 0;
    this.stats = { queued: 0, sent: 0, rejected429: 0, timedOut: 0, backoffEvents: 0, rpmThrottled: 0 };

    // History (ring buffer, last 200 requests)
    this.history = [];
    this.historyMax = 200;

    // RPM samples for chart (last 120 data points @ 1s interval = 2 min)
    this.rpmSamples = [];
    this.rpmSamplesMax = 120;

    // Alerts
    this.alerts = [];
    this.alertsMax = 50;

    // Start RPM sampler
    this._rpmSampler = setInterval(() => this._sampleRPM(), 1000);
  }

  // ── Public: enqueue ─────────────────────────────────────
  enqueue(handleRequest) {
    return new Promise((resolve, reject) => {
      const entry = {
        handleRequest,
        resolve,
        reject,
        enqueuedAt: Date.now(),
        timer: null,
      };

      entry.timer = setTimeout(() => {
        this._removeFromQueue(entry);
        this.stats.timedOut++;
        this._addAlert("TIMEOUT", "Request timed out in queue");
        reject(Object.assign(new Error("Queue timeout"), { statusCode: 504 }));
      }, this.queueTimeout);

      this.queue.push(entry);
      this.stats.queued++;
      this._drain();
    });
  }

  // ── Public: dynamic config ──────────────────────────────
  setConfig(key, value) {
    const allowed = ["rpmLimit", "minInterval", "maxConcurrent", "jitter", "currentInterval"];
    if (!allowed.includes(key)) return { ok: false, error: `Cannot set ${key}` };
    this[key] = value;
    // Reset interval if manually set
    if (key === "minInterval") this.currentInterval = value;
    this._addAlert("CONFIG", `${key} → ${value}`);
    this._drain(); // re-evaluate queue
    return { ok: true, key, value };
  }

  // ── Public: replay ───────────────────────────────────────
  getHistoryForReplay(index) {
    const entry = this.history[index];
    if (!entry) return null;
    return { method: entry.method, path: entry.path, statusCode: entry.statusCode, latency: entry.latencyMs };
  }

  // ── Internal ─────────────────────────────────────────────
  _removeFromQueue(entry) {
    const idx = this.queue.indexOf(entry);
    if (idx !== -1) this.queue.splice(idx, 1);
  }

  _getEffectiveInterval() {
    return this.currentInterval + Math.random() * this.jitter;
  }

  // ── Sliding window RPM ──────────────────────────────────
  _pruneTimestamps(now) {
    const cutoff = now - this.rpmWindowMs;
    while (this.requestTimestamps.length > 0 && this.requestTimestamps[0] < cutoff) {
      this.requestTimestamps.shift();
    }
  }

  _currentRPM(now) {
    this._pruneTimestamps(now || Date.now());
    return this.requestTimestamps.length;
  }

  _rpmWaitMs(now) {
    this._pruneTimestamps(now);
    if (this.requestTimestamps.length < this.rpmLimit) return 0;
    const oldest = this.requestTimestamps[0];
    const wait = (oldest + this.rpmWindowMs) - now + 1;
    return Math.max(wait, 0);
  }

  _sampleRPM() {
    this.rpmSamples.push(this._currentRPM());
    if (this.rpmSamples.length > this.rpmSamplesMax) this.rpmSamples.shift();
  }

  // ── Drain ───────────────────────────────────────────────
  _drain() {
    if (this.queue.length === 0) return;
    if (this.activeCount >= this.maxConcurrent) return;

    const now = Date.now();
    const interval = this._getEffectiveInterval();
    const intervalWait = Math.max(interval - (now - this.lastSentTime), 0);
    const rpmWait = this._rpmWaitMs(now);
    const totalWait = Math.max(intervalWait, rpmWait);

    if (totalWait > 0) {
      if (rpmWait > 0) this.stats.rpmThrottled++;
      setTimeout(() => this._drain(), totalWait);
      return;
    }

    const entry = this.queue.shift();
    clearTimeout(entry.timer);
    this.lastSentTime = now;
    this.requestTimestamps.push(now);
    this.activeCount++;
    this.stats.sent++;

    console.log(
      `[queue] → #${this.stats.sent} ${(entry.handleRequest.meta || {}).method || "?"} ${(entry.handleRequest.meta || {}).path || "/"} | RPM=${this._currentRPM(now)}/${this.rpmLimit} | queue=${this.queue.length}`
    );

    this._execute(entry);
  }

  async _execute(entry) {
    const meta = entry.handleRequest.meta || {};
    try {
      const result = await entry.handleRequest();
      this._recordHistory(meta, result, entry.enqueuedAt);
      this._onRequestComplete(result);
      entry.resolve(result);
    } catch (err) {
      this._recordHistory(meta, { statusCode: err.statusCode || 0 }, entry.enqueuedAt);
      this._onRequestError(err);
      entry.reject(err);
    } finally {
      this.activeCount--;
      if (this.backoffEnabled && this.currentInterval > this.minInterval) {
        const timeSince429 = Date.now() - this.last429Time;
        if (timeSince429 >= this.backoffRecoverMs) {
          this.currentInterval = this.minInterval;
        }
      }
      this._drain();
    }
  }

  _recordHistory(meta, result, enqueuedAt) {
    const now = Date.now();
    const waitMs = this.lastSentTime - enqueuedAt;
    const entry = {
      time: now,
      method: meta.method || "?",
      path: meta.path || "/",
      statusCode: result.statusCode || 0,
      latencyMs: now - enqueuedAt,
      waitMs: Math.max(waitMs, 0),
    };
    this.history.push(entry);
    if (this.history.length > this.historyMax) this.history.shift();
  }

  _onRequestComplete(result) {
    if (result && result.statusCode === 429) {
      this._triggerBackoff();
    }
  }

  _onRequestError(err) {
    if (err && err.statusCode === 429) {
      this._triggerBackoff();
    }
  }

  _triggerBackoff() {
    if (!this.backoffEnabled) return;
    this.last429Time = Date.now();
    this.currentInterval = Math.min(
      this.currentInterval * this.backoffFactor,
      this.backoffMaxInterval
    );
    this.stats.backoffEvents++;
    this.stats.rejected429++;
    this._addAlert("429", `Rate limited! backoff → ${this.currentInterval}ms`);
    console.warn(`[queue] 429 detected, backoff interval → ${this.currentInterval}ms`);
  }

  _addAlert(type, message) {
    this.alerts.push({ time: Date.now(), type, message });
    if (this.alerts.length > this.alertsMax) this.alerts.shift();
  }

  // ── Status ──────────────────────────────────────────────
  getStatus() {
    const now = Date.now();
    const recent = this.history.filter(h => now - h.time < 60000);
    const latencies = recent.map(h => h.latencyMs).sort((a, b) => a - b);
    const avg = latencies.length ? Math.round(latencies.reduce((s, v) => s + v, 0) / latencies.length) : 0;
    const p95 = latencies.length ? latencies[Math.floor(latencies.length * 0.95)] : 0;
    const p50 = latencies.length ? latencies[Math.floor(latencies.length * 0.5)] : 0;

    return {
      queueLength: this.queue.length,
      activeCount: this.activeCount,
      currentInterval: this.currentInterval,
      minInterval: this.minInterval,
      currentRPM: this._currentRPM(now),
      rpmLimit: this.rpmLimit,
      jitter: this.jitter,
      maxConcurrent: this.maxConcurrent,
      latency: { avg, p50, p95 },
      stats: { ...this.stats },
      rpmSamples: [...this.rpmSamples],
      history: this.history.slice(-30),
      alerts: this.alerts.slice(-10),
    };
  }

  destroy() {
    clearInterval(this._rpmSampler);
  }
}

module.exports = RequestQueue;
