// k6 load test for the 3-replica gateway behind NGINX. One algorithm per run:
//   cd backend && docker compose up -d --build
//   docker compose run --rm -e ALGO=token-bucket k6
// ALGO: token-bucket | leaky-bucket | fixed-window | sliding-window-log
//
// CLIENTS clients send RATE requests/s in total, spread evenly. Every algorithm
// is configured for the same limit, 10 requests/s per client, and the offered
// load is well above it, so the limiter is saturated. That makes "allowed"
// predictable: each client may get at most about 10 + 10 x seconds through
// (one burst or window's worth, then the sustained rate). Accuracy compares
// the 200s counted here against that ceiling across all clients.
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://lb';
const ALGO = __ENV.ALGO || 'token-bucket';
const RATE = Number(__ENV.RATE || 2000);
const CLIENTS = Number(__ENV.CLIENTS || 50);
const SECONDS = Number(__ENV.SECONDS || 30);
const LIMIT_PER_SEC = 10;

const CONFIGS = {
  'token-bucket': { algorithm: 'token-bucket', capacity: LIMIT_PER_SEC, refillRate: LIMIT_PER_SEC },
  'leaky-bucket': { algorithm: 'leaky-bucket', capacity: LIMIT_PER_SEC, leakRate: LIMIT_PER_SEC },
  'fixed-window': { algorithm: 'fixed-window', windowSec: 1, maxRequests: LIMIT_PER_SEC },
  'sliding-window-log': { algorithm: 'sliding-window-log', windowSec: 1, maxRequests: LIMIT_PER_SEC },
};

const allowed = new Counter('allowed');
const rejected = new Counter('rejected');

export const options = {
  scenarios: {
    saturate: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: `${SECONDS}s`,
      preAllocatedVUs: 200,
      maxVUs: 1000,
    },
  },
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
  thresholds: {
    checks: ['rate==1'], // every response must be a 200 or a 429: no errors
  },
};

export function setup() {
  const res = http.put(`${BASE}/api/rate-limit/config`, JSON.stringify(CONFIGS[ALGO]), {
    headers: { 'Content-Type': 'application/json' },
  });
  if (res.status !== 204) throw new Error(`config failed: ${res.status} ${res.body}`);
  // A fresh prefix per run, so limiter state left in Redis by earlier runs doesn't count.
  return { prefix: `${ALGO}-${Date.now()}` };
}

export default function ({ prefix }) {
  const client = `${prefix}-${exec.scenario.iterationInTest % CLIENTS}`;
  const res = http.post(`${BASE}/api/rate-limit/evaluate`, JSON.stringify({ clientId: client }), {
    headers: { 'Content-Type': 'application/json' },
  });
  check(res, { '200 or 429': (r) => r.status === 200 || r.status === 429 });
  if (res.status === 200) allowed.add(1);
  else if (res.status === 429) rejected.add(1);
}

export function handleSummary(data) {
  const m = data.metrics;
  const count = (name) => (m[name] ? m[name].values.count : 0);
  const ms = (stat) => m.http_req_duration.values[stat].toFixed(1);
  const ok = count('allowed');
  const ceiling = CLIENTS * LIMIT_PER_SEC * (1 + SECONDS);
  const failed = m.checks.values.fails;
  const row = [
    ALGO,
    (count('http_reqs') / (data.state.testRunDurationMs / 1000)).toFixed(0),
    ms('med'),
    ms('p(95)'),
    ms('p(99)'),
    `${ok} / ${ceiling} (${((100 * ok) / ceiling).toFixed(1)}%)`,
    count('rejected'),
    failed,
  ];
  return {
    stdout:
      `\n${ALGO}: ${RATE} req/s offered by ${CLIENTS} clients for ${SECONDS}s` +
      `, dropped iterations: ${count('dropped_iterations')}\n` +
      '| algorithm | req/s | p50 ms | p95 ms | p99 ms | allowed / ceiling | 429s | errors |\n' +
      `| ${row.join(' | ')} |\n`,
  };
}
