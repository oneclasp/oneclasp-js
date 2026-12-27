/** Typed API error. `status` 0 means the request never got an HTTP response (timeout / network). */
export class OneClaspApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  /** Seconds the server asked us to wait (429/503), if any. */
  readonly retryAfter: number | null;
  readonly details: unknown;

  constructor(init: { status: number; code: string; message: string; requestId?: string | null; retryAfter?: number | null; details?: unknown }) {
    super(init.message);
    this.name = 'OneClaspApiError';
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId ?? null;
    this.retryAfter = init.retryAfter ?? null;
    this.details = init.details;
  }
}

/** Fallback codes when the body is not the standard `{error:{code,message,requestId}}` envelope. */
export function codeForStatus(status: number): string {
  const m: Record<number, string> = {
    400: 'bad_request', 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 410: 'gone',
    413: 'payload_too_large', 422: 'unprocessable', 429: 'rate_limited', 500: 'internal', 502: 'bad_gateway', 503: 'unavailable',
  };
  return m[status] ?? (status >= 500 ? 'server_error' : 'http_error');
}

/** Parses Retry-After as delta-seconds or HTTP-date. */
export function parseRetryAfter(v: string | null, now = Date.now()): number | null {
  if (!v) return null;
  if (/^\d+$/.test(v.trim())) return Number(v.trim());
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, Math.ceil((t - now) / 1000));
}
