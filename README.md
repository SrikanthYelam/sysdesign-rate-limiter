# Distributed Rate Limiter & Traffic Shaper Simulator

[![CI](https://github.com/SrikanthYelam/sysdesign-rate-limiter/actions/workflows/ci.yml/badge.svg)](https://github.com/SrikanthYelam/sysdesign-rate-limiter/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**[▶ Live demo](https://srikanthyelam.github.io/sysdesign-rate-limiter/)**

An interactive simulator for four classic rate-limiting algorithms: **Token
Bucket**, **Leaky Bucket**, **Fixed Window Counter**, and **Sliding Window
Log**. Send steady or bursty traffic through an API gateway and watch each
algorithm's internal state, decisions (200 / 429) and throughput live.

It also runs against a real **distributed backend**: three ASP.NET Core
gateway replicas behind NGINX, sharing one limit in Redis through an atomic Lua
script, with a concurrency test that proves the limit holds.

![A 25-request burst drains the token bucket; the overflow is rejected with 429, then the bucket refills](docs/screenshots/demo.gif)

Built with React, TypeScript, Tailwind CSS and Framer Motion on the front end;
.NET 11, Redis, NGINX and Docker on the back end.

## Screenshots

**Client-side engine:** the algorithm runs in the browser. Here a 25-request
burst has emptied the token bucket, and the overflow drops as 429s.

![Client-side engine: Token Bucket after a 25-request burst](docs/screenshots/client-engine.png)

**.NET + Redis backend:** every request is a real HTTP call through NGINX to
one of three gateway replicas sharing one bucket in Redis. Allowed traffic
holds at the 5/s refill rate, and the gateway box shows which replica answered.

![Backend mode: requests split across three gateway replicas](docs/screenshots/backend.png)

## Run it

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # algorithm unit tests (Vitest)
npm run build      # type-check + production build
```

The live demo runs the client-side engine only; backend mode needs the local
setup below.

## Distributed gateway (Phase 2)

All four algorithms run in the backend too. Needs the .NET 11 SDK and Docker.

```bash
cd backend
docker compose up --build    # Redis + 3 gateway replicas + NGINX on http://localhost:8080
dotnet test                  # concurrency tests: 100 parallel requests across 3 instances
```

If port 8080 is taken, start the stack with `LB_PORT=8081 docker compose up`
and run the simulator with the same `LB_PORT` so its proxy follows.

The test starts a real Redis with Testcontainers and, for each algorithm,
checks that exactly the limit (10) passes, however the burst is interleaved
across instances. Replacing the atomic Lua scripts with a plain read-then-write
makes all four fail (87 to 100 requests pass).

Try it by hand once the stack is up:

```bash
curl -X PUT localhost:8080/api/rate-limit/config -H 'content-type: application/json' \
  -d '{"algorithm":"token-bucket","capacity":10,"refillRate":1}'
curl -i -X POST localhost:8080/api/rate-limit/evaluate -H 'content-type: application/json' \
  -d '{"requestId":"r1","clientId":"me"}'    # X-Instance shows which replica answered
```

### Use it from the simulator

With the stack up, run `npm run dev` and pick **.NET + Redis Backend** under
Execution Mode. The dev server proxies `/api` to `localhost:8080`, so every
request in the pipeline becomes a real HTTP call through NGINX to one of the
replicas. The gateway box then shows the quota left (or, for the Leaky Bucket,
how many requests are queued) and how many requests each replica
(`X-Instance`) answered.

### Load test

A [k6](https://k6.io) script drives the running stack from inside the Compose
network, so there is nothing to install:

```bash
docker compose run --rm -e ALGO=token-bucket k6    # or leaky-bucket, fixed-window, sliding-window-log
```

50 clients send 2,000 requests/s in total for 30 s, four times their limit.
Every algorithm is set to the same limit of 10 requests/s per client. That
makes the right number of 200s predictable: at most 10 + 10 × 30 = 310 per
client, 15,500 in all. **Accuracy** is the share of that ceiling that got
through. Too low means the limiter is stricter than configured. Above 100%
would mean it leaks.

Medians of three runs on a laptop (Docker Desktop, 8 CPUs, with k6, NGINX, the
3 replicas and Redis all on the same VM):

| Algorithm | Throughput | p50 | p95 | p99 | Allowed / ceiling | Errors |
|---|---|---|---|---|---|---|
| Token Bucket | 1,999 req/s | 1.8 ms | 16 ms | 51 ms | 15,450 / 15,500 (99.7%) | 0 |
| Leaky Bucket | 1,999 req/s | 1.9 ms | 20 ms | 58 ms | 15,450 / 15,500 (99.7%) | 0 |
| Fixed Window | 1,993 req/s | 1.9 ms | 19 ms | 75 ms | 15,453 / 15,500 (99.7%) | 0 |
| Sliding Window Log | 1,998 req/s | 1.8 ms | 25 ms | 68 ms | 15,000 / 15,500 (96.8%) | 0 |

What the numbers show:

- **Cost is the same for all four.** Each decision is one Lua script and one
  Redis round trip. The differences between rows are within run-to-run noise,
  and the tail comes from sharing one VM.
- **99.7% is the most a 30 s test can show.** It means 309 of 310 per
  client. Each client's first and last requests are 29.975 s apart, so the
  bucket earns 299.75 tokens after its initial 10, and the last partial token
  is never spent. The Fixed Window varies more between runs (97.5–100%)
  because its windows line up with whole wall-clock seconds, so the two
  partial windows at either end differ from run to run.
- **The limit holds exactly under load.** About 45,000 requests were rejected
  in each run, and none got through that shouldn't have.
- **The Sliding Window Log is the strictest.** It allows exactly 300 per
  client (15,000): never more than 10 in *any* rolling second. The others let
  one extra burst or window's worth through (310).
- **It stays accurate past saturation.** Token Bucket at 4,000 req/s still had
  a 4 ms p50. At 6,000 req/s the setup saturates (5,641 req/s served, p50
  25 ms), but accuracy stays at 99.9%.

## Project layout

```
src/
  algorithms/   Pure, framework-free algorithm classes (readable reference code)
  engine/       IRateLimiterProvider strategy interface
                  ClientSimulationProvider: Phase 1, runs algorithms in-browser
                  RemoteApiProvider: Phase 2, calls the .NET gateway over REST
  hooks/        useSimulation: traffic generator, particles, telemetry sampling
  components/   Controls, live pipeline + per-algorithm visualizers, telemetry
  data/         "Under the Hood" reference content
backend/
  src/RateLimiter.Gateway/        ASP.NET Core gateway: config + evaluate endpoints
  tests/RateLimiter.Gateway.Tests/ Concurrency tests across 3 instances (Testcontainers)
  docker-compose.yml, nginx.conf  Redis + 3 replicas + round-robin load balancer
  loadtest/                       k6 script (run through Compose)
backend-reference/
  README.md       Phase 2 plan: ASP.NET Core + Redis + Lua
  *.lua           One atomic Redis script per algorithm (embedded by the gateway)
```

## Design decisions

### Distributed backend

- **One atomic Lua script per decision.** With several gateway instances, a
  naive `GET` → compute → `SET` lets two instances read "1 token left" at the
  same moment and both allow a request. Redis runs a Lua script as one atomic
  step, so read, refill, spend and write can't interleave, and it costs a
  single round trip.
- **A test that proves it.** For each algorithm, the concurrency test sends 100
  simultaneous requests across 3 gateway instances sharing one Redis and
  expects exactly the limit (10) to pass. Swapping the scripts for a plain
  read-then-write lets **87 to 100** through, so the test genuinely catches
  the race.
- **Redis owns the clock.** The scripts read time with Redis `TIME` instead of
  trusting each gateway's clock, so clock skew between instances can't change
  the result.
- **Cluster-safe keys.** Every script touches one fixed key per client, with
  the client id in a `{hash tag}`. The fixed window stores its window start
  next to the count instead of building a new key per window inside the
  script, which Redis Cluster wouldn't allow.
- **The Leaky Bucket is a schedule, not a list.** Redis stores only the time
  the next request may leave. Each accepted request takes the next departure
  slot, so requests leave in order, one per interval, and the queue length is
  the backlog divided by the interval. As in NGINX `limit_req`, a request
  holds its slot for a full interval, so a burst admits exactly `capacity`
  however it is spread.
- **The caller waits, not the gateway.** For a queued request the gateway
  answers at once with `delayMs`, its slot time, and the simulator waits that
  long. Holding the HTTP request open in the gateway would also work, and is
  what a proxy in front of real traffic would do. But a browser allows only
  about 6 connections per host, so the simulator could never queue more than 6.
- **Config lives in Redis**, so a change from any instance applies to all of
  them.
- **Connect at startup.** The first version opened the Redis connection on the
  first request. A burst hitting a freshly started instance blocked thread-pool
  threads on that connect and every Redis call timed out after 5 s. The test
  caught it.

### Simulator

- **Algorithms own no clock.** Every method takes `now` explicitly, so the
  classes are deterministic and easy to test or port.
- **The UI only talks to `IRateLimiterProvider`.** The same UI runs the
  in-browser engine or the remote backend. Its async `evaluateRequest(id)` also
  models queueing: a Leaky Bucket decision resolves only when the request drips
  out of the queue.
- **The Leaky Bucket doesn't bank idle time.** While the queue is empty its
  leak clock stays at most one interval behind, otherwise a burst after a quiet
  period would be released all at once, which is exactly what a leaky bucket is
  meant to prevent.
- **Bounded animation state.** A particle is removed from React state when its
  final (200 or 429) animation completes, the particle list is capped, and all
  timers are cleared on unmount. High-frequency metrics live in refs and are
  sampled into state every 500 ms.
- **Traffic that keeps its rate under load.** Arrivals follow a schedule of due
  times instead of chained timers, so a busy main thread catches up rather
  than silently sending less. At 50 rps the naive version measured only 27.
