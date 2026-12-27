import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { z } from 'zod';
import { OneClaspApiError, codeForStatus, parseRetryAfter } from './errors.js';
import {
  Analytics, DeleteResult, ErrorEnvelope, ImportEnvelope, LeadPage, Project, ProjectEnvelope, ProjectPage, PublishResult,
  Upload, Usage, VersionEnvelope, type ImportSession, type Version, type Visibility,
} from './schemas.js';

export interface OneClaspClientOptions {
  baseUrl: string;
  apiKey: string;
  /** Per-attempt timeout (default 30s). */
  timeoutMs?: number;
  /** Retries on 429/503 (default 3, max 3). */
  maxRetries?: number;
  /** Base backoff when no Retry-After is given (default 500ms, doubled per attempt, with jitter). */
  retryBaseMs?: number;
  /** Upper bound on any single wait, incl. Retry-After (default 60s). */
  maxRetryDelayMs?: number;
  fetch?: typeof fetch;
  userAgent?: string;
  /** Test hook. */
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export type CreateVersionInput =
  | { kind: 'html'; html: string; note?: string }
  | { kind: 'static'; uploadId: string; entrypoint?: string; spa?: boolean; note?: string }
  | { kind: 'static'; manifest: { files: Array<{ path: string; assetId: string }>; entrypoint?: string; spa?: boolean }; note?: string };

export interface CreateProjectInput {
  title: string;
  type: 'file' | 'html' | 'website' | 'collection' | 'document' | 'app';
  visibility?: Visibility;
  slug?: string;
  uploadId?: string;
  assetIds?: string[];
  /** Required by the server when creating a project that is public from the start. */
  confirmPublic?: boolean;
}

export interface SetAccessInput {
  visibility?: Visibility;
  password?: string | null;
  expiresAt?: string | null;
  revoke?: boolean;
  /** Explicit consent for public exposure (server returns 422 without it). */
  confirmPublic?: boolean;
}

export interface ListProjectsFilter {
  status?: string;
  type?: string;
  q?: string;
  limit?: number;
}

const RETRY_STATUSES = new Set([429, 503]);
const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const enc = encodeURIComponent;

export class OneClaspClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly userAgent: string;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: OneClaspClientOptions) {
    if (!opts.baseUrl) throw new Error('OneClaspClient: baseUrl is required');
    if (!opts.apiKey) throw new Error('OneClaspClient: apiKey is required');
    const u = new URL(opts.baseUrl);
    if (u.username || u.password) throw new Error('OneClaspClient: credentials in baseUrl are not allowed');
    this.baseUrl = u.toString().replace(/\/$/, '');
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxRetries = Math.min(3, Math.max(0, opts.maxRetries ?? 3));
    this.retryBaseMs = opts.retryBaseMs ?? 500;
    this.maxRetryDelayMs = opts.maxRetryDelayMs ?? 60_000;
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.userAgent = opts.userAgent ?? 'oneclasp-sdk/0.1.0';
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Core request: JSON in/out, Zod-validated, retry on 429/503 with the same idempotency key. */
  async request<S extends z.ZodType>(method: string, path: string, schema: S, body?: unknown, opts: RequestOptions = {}): Promise<z.infer<S>> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      accept: 'application/json',
      'user-agent': this.userAgent,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (WRITE_METHODS.has(method)) headers['idempotency-key'] = opts.idempotencyKey ?? randomUUID();
    const payload = body === undefined ? undefined : JSON.stringify(body);

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      try {
        res = await this.fetchImpl(`${this.baseUrl}${path}`, { method, headers, body: payload, signal, redirect: 'error' });
      } catch (err) {
        const e = err as Error;
        if (timeout.aborted) throw new OneClaspApiError({ status: 0, code: 'timeout', message: `request timed out after ${this.timeoutMs}ms` });
        if (opts.signal?.aborted) throw new OneClaspApiError({ status: 0, code: 'aborted', message: 'request aborted' });
        throw new OneClaspApiError({ status: 0, code: 'network_error', message: e.message });
      }
      const requestId = res.headers.get('x-request-id');
      if (res.ok) {
        const text = await res.text();
        let json: unknown;
        try {
          json = text ? JSON.parse(text) : {};
        } catch {
          throw new OneClaspApiError({ status: res.status, code: 'invalid_response', message: 'response was not JSON', requestId });
        }
        const parsed = schema.safeParse(json);
        if (!parsed.success) {
          throw new OneClaspApiError({ status: res.status, code: 'invalid_response', message: 'response failed schema validation', requestId, details: parsed.error.issues });
        }
        return parsed.data;
      }
      const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
      if (RETRY_STATUSES.has(res.status) && attempt < this.maxRetries) {
        await res.body?.cancel().catch(() => undefined);
        const backoff = this.retryBaseMs * 2 ** attempt * (0.5 + Math.random() / 2);
        await this.sleep(Math.min(this.maxRetryDelayMs, retryAfter !== null ? retryAfter * 1000 : backoff));
        continue;
      }
      throw await toApiError(res, requestId, retryAfter);
    }
  }

  // ---- uploads (p.13) ----
  createUpload(input: { name: string; type: string; size: number; projectId?: string }, opts?: RequestOptions): Promise<Upload> {
    return this.request('POST', '/v1/uploads', Upload, { name: input.name, type: input.type, size: input.size, project_id: input.projectId }, opts);
  }

  /** PUTs bytes straight to the signed URL (never sends the API key). Reports progress per chunk. */
  async uploadFile(upload: Pick<Upload, 'upload_url' | 'method' | 'headers'>, data: Uint8Array, onProgress?: (sent: number, total: number) => void): Promise<void> {
    if (!upload.upload_url) throw new OneClaspApiError({ status: 0, code: 'invalid_upload', message: 'upload has no signed URL' });
    const url = new URL(upload.upload_url);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new OneClaspApiError({ status: 0, code: 'invalid_upload', message: 'unsupported upload URL scheme' });
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const total = data.byteLength;
    await new Promise<void>((resolve, reject) => {
      const req = send(url, {
        method: upload.method ?? 'PUT',
        headers: { ...(upload.headers ?? {}), 'content-length': String(total) },
        timeout: Math.max(this.timeoutMs, 120_000),
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c.length < 4096 ? c : ''));
        res.on('end', () => {
          const s = res.statusCode ?? 0;
          if (s >= 200 && s < 300) resolve();
          else reject(new OneClaspApiError({ status: s, code: 'upload_failed', message: `upload rejected (${s})${body ? `: ${body.slice(0, 200)}` : ''}` }));
        });
      });
      req.on('timeout', () => req.destroy(new OneClaspApiError({ status: 0, code: 'timeout', message: 'upload timed out' })));
      req.on('error', (e) => reject(e instanceof OneClaspApiError ? e : new OneClaspApiError({ status: 0, code: 'network_error', message: e.message })));
      const CHUNK = 256 * 1024;
      let sent = 0;
      const pump = () => {
        while (sent < total) {
          const end = Math.min(total, sent + CHUNK);
          const ok = req.write(data.subarray(sent, end));
          sent = end;
          onProgress?.(sent, total);
          if (!ok) {
            req.once('drain', pump);
            return;
          }
        }
        req.end();
      };
      if (total === 0) {
        onProgress?.(0, 0);
        req.end();
      } else pump();
    });
  }

  completeUpload(uploadId: string, idempotencyKey: string = randomUUID()): Promise<Upload> {
    return this.request('POST', `/v1/uploads/${enc(uploadId)}/complete`, Upload, {}, { idempotencyKey });
  }

  getUpload(uploadId: string): Promise<Upload> {
    return this.request('GET', `/v1/uploads/${enc(uploadId)}`, Upload);
  }

  // ---- projects & versions ----
  createProject(input: CreateProjectInput, opts?: RequestOptions): Promise<z.infer<typeof ProjectEnvelope>> {
    return this.request('POST', '/v1/projects', ProjectEnvelope, {
      title: input.title,
      type: input.type,
      visibility: input.visibility,
      slug: input.slug,
      upload_id: input.uploadId,
      asset_ids: input.assetIds,
      confirm_public: input.confirmPublic,
    }, opts);
  }

  getProject(projectId: string): Promise<z.infer<typeof ProjectEnvelope>> {
    return this.request('GET', `/v1/projects/${enc(projectId)}`, ProjectEnvelope);
  }

  async createVersion(projectId: string, input: CreateVersionInput, opts?: RequestOptions): Promise<Version> {
    let body: Record<string, unknown>;
    if (input.kind === 'html') body = { kind: 'html', html: input.html, note: input.note };
    else if ('uploadId' in input) body = { kind: 'static', upload_id: input.uploadId, entrypoint: input.entrypoint, spa: input.spa, note: input.note };
    else {
      body = {
        kind: 'static',
        manifest: { files: input.manifest.files.map((f) => ({ path: f.path, asset_id: f.assetId })), entrypoint: input.manifest.entrypoint, spa: input.manifest.spa },
        note: input.note,
      };
    }
    return (await this.request('POST', `/v1/projects/${enc(projectId)}/versions`, VersionEnvelope, body, opts)).version;
  }

  /** Atomic activation with optimistic concurrency: 409 when `expectedVersion` is stale. */
  publish(projectId: string, input: { expectedVersion: number; versionId?: string; confirmPublic?: boolean }, idempotencyKey: string = randomUUID()): Promise<PublishResult> {
    return this.request('POST', `/v1/projects/${enc(projectId)}/publish`, PublishResult, {
      expected_version: input.expectedVersion,
      version_id: input.versionId,
      confirm_public: input.confirmPublic,
    }, { idempotencyKey });
  }

  rollback(projectId: string, versionId: string, idempotencyKey: string = randomUUID()): Promise<PublishResult> {
    return this.request('POST', `/v1/projects/${enc(projectId)}/rollback`, PublishResult, { version_id: versionId }, { idempotencyKey });
  }

  listProjectsPage(filter: ListProjectsFilter & { cursor?: string } = {}): Promise<z.infer<typeof ProjectPage>> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(filter)) if (v !== undefined && v !== '') q.set(k, String(v));
    const s = q.toString();
    return this.request('GET', `/v1/projects${s ? `?${s}` : ''}`, ProjectPage);
  }

  /** Cursor iterator over all projects of the caller's workspace. */
  async *listProjects(filter: ListProjectsFilter = {}): AsyncGenerator<z.infer<typeof Project>> {
    let cursor: string | undefined;
    for (let pages = 0; pages < 10_000; pages++) {
      const page = await this.listProjectsPage({ ...filter, cursor });
      yield* page.data;
      if (!page.next_cursor || page.next_cursor === cursor) return;
      cursor = page.next_cursor;
    }
  }

  setAccess(projectId: string, input: SetAccessInput, opts?: RequestOptions): Promise<z.infer<typeof ProjectEnvelope>> {
    if (input.visibility === 'public' && !input.confirmPublic) {
      return Promise.reject(new OneClaspApiError({ status: 0, code: 'confirmation_required', message: 'making a project public requires confirmPublic: true' }));
    }
    return this.request('PATCH', `/v1/projects/${enc(projectId)}/access`, ProjectEnvelope, {
      visibility: input.visibility,
      password: input.password,
      expires_at: input.expiresAt,
      revoke: input.revoke,
      confirm_public: input.confirmPublic,
    }, opts);
  }

  getAnalytics(projectId: string, range: { from: string; to: string }): Promise<z.infer<typeof Analytics>> {
    return this.request('GET', `/v1/projects/${enc(projectId)}/analytics?from=${enc(range.from)}&to=${enc(range.to)}`, Analytics);
  }

  getLeads(projectId: string, opts: { cursor?: string; limit?: number } = {}): Promise<z.infer<typeof LeadPage>> {
    const q = new URLSearchParams();
    if (opts.cursor) q.set('cursor', opts.cursor);
    if (opts.limit) q.set('limit', String(opts.limit));
    const s = q.toString();
    return this.request('GET', `/v1/projects/${enc(projectId)}/leads${s ? `?${s}` : ''}`, LeadPage);
  }

  getUsage(): Promise<z.infer<typeof Usage>> {
    return this.request('GET', '/v1/usage', Usage);
  }

  /** Destructive: refuses locally unless `confirm: true` is passed explicitly. */
  deleteProject(projectId: string, opts: { confirm: true } & RequestOptions): Promise<z.infer<typeof DeleteResult>> {
    if ((opts as { confirm?: unknown } | undefined)?.confirm !== true) {
      return Promise.reject(new OneClaspApiError({ status: 0, code: 'confirmation_required', message: 'deleteProject requires { confirm: true }' }));
    }
    return this.request('DELETE', `/v1/projects/${enc(projectId)}?confirm=true`, DeleteResult, undefined, opts);
  }

  // ---- imports (p.37) ----
  async createImport(input: { provider: string; format?: string; projectId?: string }, opts?: RequestOptions): Promise<ImportSession> {
    return (await this.request('POST', '/v1/imports', ImportEnvelope, { provider: input.provider, format: input.format, project_id: input.projectId }, opts)).import;
  }
  async validateImport(importId: string, input: { uploadId?: string; html?: string } = {}, opts?: RequestOptions): Promise<ImportSession> {
    return (await this.request('POST', `/v1/imports/${enc(importId)}/validate`, ImportEnvelope, { upload_id: input.uploadId, html: input.html }, opts)).import;
  }
  async publishImport(importId: string, input: { visibility?: Visibility; slug?: string; confirmPublic?: boolean } = {}, idempotencyKey: string = randomUUID()): Promise<ImportSession> {
    return (await this.request('POST', `/v1/imports/${enc(importId)}/publish`, ImportEnvelope, {
      visibility: input.visibility, slug: input.slug, confirm_public: input.confirmPublic,
    }, { idempotencyKey })).import;
  }
  async getImportStatus(importId: string): Promise<ImportSession> {
    return (await this.request('GET', `/v1/imports/${enc(importId)}/status`, ImportEnvelope)).import;
  }
}

async function toApiError(res: Response, requestId: string | null, retryAfter: number | null): Promise<OneClaspApiError> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    /* body unreadable */
  }
  let parsed: ReturnType<typeof ErrorEnvelope.safeParse> | null = null;
  try {
    parsed = ErrorEnvelope.safeParse(JSON.parse(text));
  } catch {
    parsed = null;
  }
  if (parsed?.success) {
    const e = parsed.data.error;
    return new OneClaspApiError({ status: res.status, code: e.code, message: e.message, requestId: e.requestId ?? requestId, retryAfter, details: e.details });
  }
  return new OneClaspApiError({ status: res.status, code: codeForStatus(res.status), message: `HTTP ${res.status}`, requestId, retryAfter });
}
