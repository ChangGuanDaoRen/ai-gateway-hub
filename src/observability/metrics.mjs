// Low-dependency in-process metrics with bounded label cardinality.
// Counters, gauges and fixed-bucket latency histograms (milliseconds).
const BUCKETS_MS = Object.freeze([5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 15000, 60000, 300000]);

function cleanLabelValue(v, maxLen = 80) {
  const s = String(v ?? '').replace(/[\r\n\t]/g, ' ').trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

export class MetricsRegistry {
  constructor({ maxValuesPerLabel = 64, now = () => Date.now() } = {}) {
    this.maxValuesPerLabel = maxValuesPerLabel;
    this.now = now;
    this.counters = new Map();
    this.gauges = new Map();
    this.histograms = new Map();
    this.labelValues = new Map(); // label key -> Set
    this.startedAt = now();
  }

  _labelsKey(labels) {
    const entries = Object.entries(labels || {})
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .sort(([a], [b]) => a.localeCompare(b));
    const parts = [];
    const boundedLabels = {};
    for (const [k, raw] of entries) {
      const key = String(k).slice(0, 40);
      let val = cleanLabelValue(raw);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      let seen = this.labelValues.get(key);
      if (!seen) { seen = new Set(); this.labelValues.set(key, seen); }
      if (!seen.has(val)) {
        if (seen.size >= this.maxValuesPerLabel) val = '_other';
        else seen.add(val);
      }
      parts.push(`${key}=${val}`);
      boundedLabels[key] = val;
    }
    return { key: parts.join(','), labels: boundedLabels };
  }

  _mapFor(map, name, labels, factory) {
    const keyed = this._labelsKey(labels);
    const key = `${name}{${keyed.key}}`;
    let rec = map.get(key);
    if (!rec) {
      rec = factory();
      rec.name = name;
      rec.labels = keyed.labels;
      map.set(key, rec);
    }
    return rec;
  }

  inc(name, labels = {}, value = 1) {
    if (!Number.isFinite(value)) return;
    const rec = this._mapFor(this.counters, name, labels, () => ({ value: 0, updatedAt: this.now() }));
    rec.value += value;
    rec.updatedAt = this.now();
  }

  setGauge(name, labels = {}, value) {
    if (!Number.isFinite(value)) return;
    const rec = this._mapFor(this.gauges, name, labels, () => ({ value: 0, updatedAt: this.now() }));
    rec.value = value;
    rec.updatedAt = this.now();
  }

  observe(name, labels = {}, value) {
    if (!Number.isFinite(value)) return;
    const rec = this._mapFor(this.histograms, name, labels, () => ({
      count: 0, sum: 0, min: Infinity, max: -Infinity, buckets: new Array(BUCKETS_MS.length + 1).fill(0), updatedAt: this.now(),
    }));
    rec.count += 1;
    rec.sum += value;
    if (value < rec.min) rec.min = value;
    if (value > rec.max) rec.max = value;
    let placed = false;
    for (let i = 0; i < BUCKETS_MS.length; i += 1) {
      if (value <= BUCKETS_MS[i]) { rec.buckets[i] += 1; placed = true; break; }
    }
    if (!placed) rec.buckets[BUCKETS_MS.length] += 1;
    rec.updatedAt = this.now();
  }

  snapshot() {
    const counters = [];
    for (const [key, rec] of this.counters) {
      counters.push({ name: rec.name, labels: rec.labels, value: rec.value });
    }
    const gauges = [];
    for (const [key, rec] of this.gauges) {
      gauges.push({ name: rec.name, labels: rec.labels, value: rec.value });
    }
    const histograms = [];
    for (const [key, rec] of this.histograms) {
      histograms.push({
        name: rec.name, labels: rec.labels, count: rec.count,
        sum: rec.sum,
        avg: rec.count ? rec.sum / rec.count : 0,
        min: rec.count ? rec.min : null,
        max: rec.count ? rec.max : null,
        bucketsMs: BUCKETS_MS,
        bucketCounts: [...rec.buckets],
      });
    }
    return {
      startedAt: new Date(this.startedAt).toISOString(),
      uptimeMs: this.now() - this.startedAt,
      counters, gauges, histograms,
      cardinality: { labelValues: Object.fromEntries([...this.labelValues].map(([k, v]) => [k, v.size])) },
    };
  }
}

export function quantileFromHistogram(hist, q) {
  if (!hist || !hist.count) return null;
  const idx = Math.min(hist.bucketsMs.length - 1, Math.max(0, Math.floor(q * (hist.bucketsMs.length - 1))));
  // Conservative upper bound estimate from bucket layout.
  return hist.bucketsMs[idx];
}
