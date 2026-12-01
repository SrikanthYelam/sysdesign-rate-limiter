import { describe, expect, it } from 'vitest';
import { FixedWindowCounter, LeakyBucket, SlidingWindowLog, TokenBucket, type RateLimiter } from '.';

/** Fire `n` requests at the same instant and count how many get `status`. */
function fire(limiter: RateLimiter, n: number, now: number, status = 'allowed'): number {
  let hits = 0;
  for (let i = 0; i < n; i++) if (limiter.tryAcquire(`r${now}-${i}`, now).status === status) hits++;
  return hits;
}

describe('TokenBucket', () => {
  it('lets a burst through up to the capacity, then rejects', () => {
    const tb = new TokenBucket(10, 5, 0);
    expect(fire(tb, 25, 0)).toBe(10);
  });

  it('refills at the configured rate', () => {
    const tb = new TokenBucket(10, 5, 0);
    fire(tb, 10, 0); // drain
    expect(fire(tb, 25, 1000)).toBe(5); // 1s at 5 tokens/s
  });

  it('never refills beyond the capacity', () => {
    const tb = new TokenBucket(10, 5, 0);
    expect(fire(tb, 25, 60_000)).toBe(10);
  });

  it('reports when the next token will be available', () => {
    const tb = new TokenBucket(1, 4, 0);
    tb.tryAcquire('a', 0);
    expect(tb.tryAcquire('b', 0).retryAfterMs).toBe(250);
  });
});

describe('LeakyBucket', () => {
  /** Advance in 10ms steps and record the time each request is released. */
  function drain(lb: LeakyBucket, untilMs: number): number[] {
    const times: number[] = [];
    for (let t = 0; t <= untilMs; t += 10) for (const _ of lb.advance(t)) times.push(t);
    return times;
  }

  it('queues up to the capacity and rejects the overflow', () => {
    const lb = new LeakyBucket(10, 5, 0);
    expect(fire(lb, 25, 0, 'queued')).toBe(10);
    expect(lb.tryAcquire('overflow', 0).status).toBe('rejected');
  });

  it('releases queued requests at a steady rate', () => {
    const lb = new LeakyBucket(10, 5, 0);
    fire(lb, 10, 0);
    const released = drain(lb, 3000);
    expect(released).toHaveLength(10);
    const gaps = released.slice(1).map((t, i) => t - released[i]);
    expect(gaps.every((g) => g === 200)).toBe(true); // 1000ms / 5 per second
  });

  it('does not bank unused drips while idle', () => {
    const lb = new LeakyBucket(10, 5, 0);
    lb.advance(10_000); // long idle period
    fire(lb, 5, 10_000);
    // A bucket that "saved up" drips would release all five at once here.
    expect(lb.advance(10_000)).toHaveLength(1);
  });
});

describe('FixedWindowCounter', () => {
  it('allows up to the limit per window', () => {
    const fw = new FixedWindowCounter(3000, 15, 0);
    expect(fire(fw, 20, 100)).toBe(15);
  });

  it('resets at the window boundary', () => {
    const fw = new FixedWindowCounter(3000, 15, 0);
    fire(fw, 20, 100);
    expect(fire(fw, 20, 3000)).toBe(15);
  });

  it('lets 2x the limit through around a boundary (the known weakness)', () => {
    const fw = new FixedWindowCounter(3000, 15, 0);
    expect(fire(fw, 20, 2900) + fire(fw, 20, 3000)).toBe(30);
  });
});

describe('SlidingWindowLog', () => {
  it('blocks the boundary burst that Fixed Window allows', () => {
    const sw = new SlidingWindowLog(3000, 15);
    expect(fire(sw, 20, 2900) + fire(sw, 20, 3000)).toBe(15);
  });

  it('frees capacity once old entries leave the window', () => {
    const sw = new SlidingWindowLog(3000, 15);
    fire(sw, 15, 2900);
    expect(sw.tryAcquire('late', 5899).status).toBe('rejected');
    expect(sw.tryAcquire('later', 5901).status).toBe('allowed');
  });

  it('only logs accepted requests', () => {
    const sw = new SlidingWindowLog(3000, 2);
    fire(sw, 10, 0);
    const state = sw.snapshot(0);
    expect(state.kind === 'sliding-window-log' && state.log).toHaveLength(2);
  });
});
