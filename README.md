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

## Distributed gateway (Phase 2, Token Bucket)

Needs the .NET 11 SDK and Docker.

```bash
cd backend
docker compose up --build    # Redis + 3 gateway replicas + NGINX on http://localhost:8080
dotnet test                  # concurrency test: 100 parallel requests across 3 instances
```

The test starts a real Redis with Testcontainers and checks that exactly
`capacity` requests pass, however the burst is interleaved across instances.
Replacing the atomic Lua script with a plain read-then-write makes it fail
(all 100 requests pass).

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
replicas. The gateway box then shows the tokens left after the last allowed
request and how many requests each replica (`X-Instance`) answered. Only Token
Bucket is available in this mode; the other algorithms stay client-side.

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
  tests/RateLimiter.Gateway.Tests/ Concurrency test across 3 instances (Testcontainers)
  docker-compose.yml, nginx.conf  Redis + 3 replicas + round-robin load balancer
backend-reference/
  README.md       Phase 2 plan: ASP.NET Core middleware + Redis + Lua
  TokenBucket.lua Atomic Redis token bucket script (embedded by the gateway)
```

## Design decisions

### Distributed backend

- **One atomic Lua script per decision.** With several gateway instances, a
  naive `GET` → compute → `SET` lets two instances read "1 token left" at the
  same moment and both allow a request. Redis runs a Lua script as one atomic
  step, so read, refill, spend and write can't interleave, and it costs a
  single round trip.
- **A test that proves it.** The concurrency test sends 100 simultaneous
  requests across 3 gateway instances sharing one Redis and expects exactly
  `capacity` (10) to pass. Swapping the script for a plain read-then-write
  lets **all 100** through, so the test genuinely catches the race.
- **Redis owns the clock.** The script reads time with Redis `TIME` instead of
  trusting each gateway's clock, so clock skew between instances can't change
  the refill.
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
