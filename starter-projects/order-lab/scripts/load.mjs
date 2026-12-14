#!/usr/bin/env node
/**
 * Tiny load generator for the lab. No dependencies (Node 20+).
 *
 *   node scripts/load.mjs                         # 200 orders, 10 at a time
 *   node scripts/load.mjs --requests 500 --concurrency 25
 *   node scripts/load.mjs --sku HOODIE-003 --currency USD
 *
 * Prints status codes, latency percentiles, and (from Stage 2) how many
 * FX rates came from the cache vs the API.
 */
const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, i, all) => {
    if (arg.startsWith('--')) pairs.push([arg.slice(2), all[i + 1]]);
    return pairs;
  }, []),
);

const url = args.url ?? 'http://localhost:3000/orders';
const total = Number(args.requests ?? 200);
const concurrency = Number(args.concurrency ?? 10);
const skus = (args.sku ?? 'TSHIRT-001,DENIM-002,HOODIE-003').split(',');
const currencies = (args.currency ?? 'LKR,USD,EUR,GBP').split(',');

const latencies = [];
const statuses = {};
const fxSources = {};
let sent = 0;

async function worker() {
  while (sent < total) {
    const n = sent++;
    const body = {
      sku: skus[n % skus.length],
      quantity: 1 + (n % 3),
      currency: currencies[n % currencies.length],
    };
    const start = performance.now();
    let status = 'ERR';
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      status = res.status;
      const json = await res.json().catch(() => ({}));
      const source = json?.fx?.source;
      if (source) fxSources[source] = (fxSources[source] ?? 0) + 1;
    } catch (err) {
      status = err.name === 'TimeoutError' ? 'TIMEOUT' : 'ERR';
    }
    latencies.push(performance.now() - start);
    statuses[status] = (statuses[status] ?? 0) + 1;
  }
}

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;

console.log(`POST ${url}  requests=${total} concurrency=${concurrency}\n`);
const started = performance.now();
await Promise.all(Array.from({ length: concurrency }, worker));
const seconds = (performance.now() - started) / 1000;

const sorted = [...latencies].sort((a, b) => a - b);
const fmt = (ms) => `${Math.round(ms)} ms`;

console.log('Status codes  ', statuses);
if (Object.keys(fxSources).length) console.log('FX source     ', fxSources);
console.log(`Throughput     ${(total / seconds).toFixed(1)} orders/s  (${seconds.toFixed(1)} s total)`);
console.log(
  `Latency        p50 ${fmt(pct(sorted, 50))}   p95 ${fmt(pct(sorted, 95))}   p99 ${fmt(pct(sorted, 99))}   max ${fmt(sorted.at(-1) ?? 0)}`,
);
