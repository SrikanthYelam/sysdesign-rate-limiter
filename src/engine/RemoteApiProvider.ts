import type { LimiterConfig } from '../algorithms';
import type { IRateLimiterProvider, ProviderSnapshot, RateLimitDecision } from './IRateLimiterProvider';

/**
 * Phase 2 provider: forwards every decision to the ASP.NET Core + Redis
 * gateway in /backend (see its docker-compose.yml).
 *
 * REST contract:
 *   PUT  {baseUrl}/api/rate-limit/config     body: LimiterConfig
 *   POST {baseUrl}/api/rate-limit/evaluate   body: { requestId, clientId }
 *        -> 200 { remaining, delayMs }        request allowed (Leaky Bucket: after delayMs)
 *        -> 429 + Retry-After header          request throttled
 *   Every response carries X-Instance: the gateway replica that answered.
 *
 * For live internal-state visualization, the backend can push limiter state
 * over SignalR (hub: /hubs/limiter-state); `getSnapshot` would then return the
 * latest pushed state instead of null. Not wired up yet.
 */
export class RemoteApiProvider implements IRateLimiterProvider {
  readonly kind = 'remote' as const;
  private readonly origin = performance.now();

  constructor(
    private readonly baseUrl: string,
    private readonly clientId = 'simulator',
  ) {}

  async configure(config: LimiterConfig): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/rate-limit/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    });
    if (!res.ok) throw new Error(`Failed to configure remote limiter: HTTP ${res.status}`);
  }

  async evaluateRequest(requestId: string): Promise<RateLimitDecision> {
    const res = await fetch(`${this.baseUrl}/api/rate-limit/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, clientId: this.clientId }),
    });
    const decidedAt = performance.now() - this.origin;
    const servedBy = res.headers.get('X-Instance') ?? undefined;

    if (res.status === 429) {
      const retryAfterSec = Number(res.headers.get('Retry-After'));
      return {
        requestId,
        allowed: false,
        statusCode: 429,
        retryAfterMs: Number.isFinite(retryAfterSec) ? retryAfterSec * 1000 : undefined,
        decidedAt,
        servedBy,
      };
    }
    if (!res.ok) throw new Error(`Remote limiter error: HTTP ${res.status}`);

    const body = (await res.json()) as { remaining?: number; delayMs?: number };
    // Leaky Bucket: the gateway assigned a departure slot `delayMs` from now.
    // Waiting here rather than having the gateway hold the connection keeps
    // the browser's ~6-connections-per-host limit from capping the queue.
    const queuedMs = body.delayMs ?? 0;
    if (queuedMs > 0) await new Promise((resolve) => setTimeout(resolve, queuedMs));
    return {
      requestId,
      allowed: true,
      statusCode: 200,
      remaining: body.remaining,
      queuedMs,
      decidedAt: decidedAt + queuedMs,
      servedBy,
    };
  }

  getSnapshot(): ProviderSnapshot | null {
    return null; // TODO(Phase 2): return latest state pushed over SignalR.
  }

  dispose(): void {
    // TODO(Phase 2): stop the SignalR connection.
  }
}
