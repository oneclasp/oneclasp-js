import { afterEach, describe, expect, it } from 'vitest';
import { OneClaspApiError, OneClaspClient } from '../src/index.js';
import { json, project, startMock } from './mock-server.js';

let mock: Awaited<ReturnType<typeof startMock>> | undefined;
afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

const client = (url: string, extra: Partial<ConstructorParameters<typeof OneClaspClient>[0]> = {}) =>
  new OneClaspClient({ baseUrl: url, apiKey: 'plk_test_0123456789abcdef', retryBaseMs: 1, sleep: async () => {}, ...extra });

describe('[PUB-P08-04] [PUB-P13-01] [PUB-P13-02] happy path upload -> project -> publish', () => {
  it('runs the full flow with auth, idempotency and progress', async () => {
    let putBytes = 0;
    mock = await startMock({
      'POST /v1/uploads': (req, res) => {
        const b = JSON.parse(req.body.toString());
        json(res, 201, { upload_id: 'upl_1', upload_url: `${mock!.url}/signed/upl_1?sig=x`, method: 'PUT', headers: { 'content-type': b.type }, expires_at: '2026-12-13T13:00:00Z', reserved_bytes: b.size });
      },
      'PUT /signed/upl_1': (req, res) => {
        putBytes = req.body.length;
        res.writeHead(200);
        res.end();
      },
      'POST /v1/uploads/:id/complete': (_req, res) => json(res, 202, { upload_id: 'upl_1', state: 'scanning', status_url: '/v1/uploads/upl_1' }),
      'GET /v1/uploads/:id': (_req, res) => json(res, 200, { upload_id: 'upl_1', state: 'approved', retryable: false }),
      'POST /v1/projects': (_req, res) => json(res, 201, { project: project(), version: { id: 'ver_1', state: 'approved' } }),
      'POST /v1/projects/:id/publish': (_req, res) => json(res, 200, { project: project({ status: 'published', lock_version: 4 }), url: 'https://abc123def456.content.test/' }),
    });
    const c = client(mock.url);
    const data = new Uint8Array(600 * 1024).fill(7);
    const up = await c.createUpload({ name: 'site.zip', type: 'application/zip', size: data.length });
    expect(up.reserved_bytes).toBe(data.length);
    const progress: number[] = [];
    await c.uploadFile(up, data, (sent) => progress.push(sent));
    expect(putBytes).toBe(data.length);
    expect(progress.at(-1)).toBe(data.length);
    expect(progress.length).toBeGreaterThan(1);
    const done = await c.completeUpload('upl_1', 'idem-complete-1');
    expect(done.state).toBe('scanning');
    expect((await c.getUpload('upl_1')).state).toBe('approved');
    const { project: p, version } = await c.createProject({ title: 'Site', type: 'website', uploadId: 'upl_1' });
    const pub = await c.publish(p.id, { expectedVersion: p.lock_version!, versionId: version!.id }, 'idem-pub-1');
    expect(pub.url).toBe('https://abc123def456.content.test/');

    const calls = mock.calls;
    const api = calls.filter((x) => x.path.startsWith('/v1/'));
    for (const x of api) expect(x.headers.authorization).toBe('Bearer plk_test_0123456789abcdef');
    // API key never sent to the signed storage URL.
    expect(calls.find((x) => x.path.startsWith('/signed/'))!.headers.authorization).toBeUndefined();
    expect(calls.find((x) => x.path.endsWith('/complete'))!.headers['idempotency-key']).toBe('idem-complete-1');
    const pubCall = calls.find((x) => x.path.endsWith('/publish'))!;
    expect(pubCall.headers['idempotency-key']).toBe('idem-pub-1');
    expect(JSON.parse(pubCall.body.toString())).toEqual({ expected_version: 3, version_id: 'ver_1' });
  });

  it('[PUB-P13-15] every write gets an idempotency key (auto-generated when not given)', async () => {
    mock = await startMock({ 'POST /v1/projects/:id/rollback': (_q, res) => json(res, 200, { project: project(), url: 'https://x.test/' }) });
    await client(mock.url).rollback('prj_1', 'ver_0');
    expect(mock.calls[0]!.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(mock.calls[0]!.body.toString())).toEqual({ version_id: 'ver_0' });
  });
});

describe('[PUB-P13-14] retries and error mapping', () => {
  it('retries 429 honouring Retry-After, reusing the same idempotency key', async () => {
    let n = 0;
    const waits: number[] = [];
    mock = await startMock({
      'POST /v1/projects/:id/publish': (_q, res) => {
        n++;
        if (n < 3) json(res, 429, { error: { code: 'rate_limited', message: 'slow down', requestId: `req_${n}` } }, { 'retry-after': '2' });
        else json(res, 200, { project: project(), url: 'https://ok.test/' });
      },
    });
    const r = await client(mock.url, { sleep: async (ms) => void waits.push(ms) }).publish('prj_1', { expectedVersion: 1 });
    expect(r.url).toBe('https://ok.test/');
    expect(n).toBe(3);
    expect(waits).toEqual([2000, 2000]);
    const keys = new Set(mock.calls.map((c) => c.headers['idempotency-key']));
    expect(keys.size).toBe(1);
  });

  it('gives up after 3 retries on 503 with a typed error', async () => {
    mock = await startMock({ 'GET /v1/usage': (_q, res) => json(res, 503, { error: { code: 'unavailable', message: 'down', requestId: 'req_x' } }, { 'retry-after': '1' }) });
    const err = await client(mock.url).getUsage().catch((e) => e);
    expect(err).toBeInstanceOf(OneClaspApiError);
    expect(err).toMatchObject({ status: 503, code: 'unavailable', requestId: 'req_x', retryAfter: 1 });
    expect(mock.calls.length).toBe(4);
  });

  it('does not retry 4xx; maps envelope fields', async () => {
    mock = await startMock({
      'POST /v1/projects/:id/publish': (_q, res) => json(res, 409, { error: { code: 'conflict', message: 'stale expected_version', requestId: 'req_409' } }),
    });
    const err = await client(mock.url).publish('prj_1', { expectedVersion: 1 }).catch((e) => e);
    expect(err).toMatchObject({ status: 409, code: 'conflict', requestId: 'req_409', message: 'stale expected_version' });
    expect(mock.calls.length).toBe(1);
  });

  it('maps non-envelope errors by status and uses x-request-id', async () => {
    mock = await startMock({ 'GET /v1/usage': (_q, res) => { res.writeHead(413, { 'x-request-id': 'req_h' }); res.end('too big'); } });
    const err = await client(mock.url).getUsage().catch((e) => e);
    expect(err).toMatchObject({ status: 413, code: 'payload_too_large', requestId: 'req_h' });
  });

  it('rejects responses that fail schema validation', async () => {
    mock = await startMock({ 'GET /v1/usage': (_q, res) => json(res, 200, { plan: 5 }) });
    const err = await client(mock.url).getUsage().catch((e) => e);
    expect(err).toMatchObject({ code: 'invalid_response', status: 200 });
  });

  it('times out slow requests', async () => {
    mock = await startMock({ 'GET /v1/usage': (_q, res) => void setTimeout(() => json(res, 200, {}), 500) });
    const err = await client(mock.url, { timeoutMs: 50 }).getUsage().catch((e) => e);
    expect(err).toMatchObject({ status: 0, code: 'timeout' });
  });

  it('network failure -> network_error', async () => {
    const err = await client('http://127.0.0.1:9').getUsage().catch((e) => e);
    expect(err).toMatchObject({ status: 0, code: 'network_error' });
  });
});

describe('[PUB-P13-07] [PUB-P13-12] [PUB-P13-08] listing, delete and access', () => {
  it('cursor iterator walks all pages', async () => {
    mock = await startMock({
      'GET /v1/projects': (req, res) => {
        const cursor = new URL(req.path, 'http://x').searchParams.get('cursor');
        if (!cursor) json(res, 200, { data: [project({ id: 'a' }), project({ id: 'b' })], next_cursor: 'c2' });
        else json(res, 200, { data: [project({ id: 'c' })], next_cursor: null });
      },
    });
    const ids: string[] = [];
    for await (const p of client(mock.url).listProjects({ status: 'published' })) ids.push(p.id);
    expect(ids).toEqual(['a', 'b', 'c']);
    expect(mock.calls[0]!.path).toBe('/v1/projects?status=published');
    expect(mock.calls[1]!.path).toContain('cursor=c2');
  });

  it('deleteProject refuses without confirm: true and sends nothing', async () => {
    mock = await startMock({ 'DELETE /v1/projects/:id': (_q, res) => json(res, 200, { project_id: 'prj_1', state: 'deleted' }) });
    const c = client(mock.url);
    // @ts-expect-error confirm is required by the type
    await expect(c.deleteProject('prj_1', {})).rejects.toMatchObject({ code: 'confirmation_required' });
    await expect(c.deleteProject('prj_1', { confirm: false as unknown as true })).rejects.toMatchObject({ code: 'confirmation_required' });
    expect(mock.calls.length).toBe(0);
    const r = await c.deleteProject('prj_1', { confirm: true });
    expect(r.state).toBe('deleted');
    expect(mock.calls[0]!.path).toBe('/v1/projects/prj_1?confirm=true');
    expect(mock.calls[0]!.headers['idempotency-key']).toBeTruthy();
  });

  it('setAccess public requires confirmPublic', async () => {
    mock = await startMock({ 'PATCH /v1/projects/:id/access': (_q, res) => json(res, 200, { project: project({ visibility: 'public' }) }) });
    const c = client(mock.url);
    await expect(c.setAccess('prj_1', { visibility: 'public' })).rejects.toThrow(OneClaspApiError);
    const r = await c.setAccess('prj_1', { visibility: 'public', confirmPublic: true });
    expect(r.project.visibility).toBe('public');
    expect(JSON.parse(mock.calls[0]!.body.toString())).toMatchObject({ visibility: 'public', confirm_public: true });
  });

  it('[PUB-P37-01] imports, analytics, leads, versions', async () => {
    const imp = { id: 'imp_1', provider: 'claude', state: 'created' };
    mock = await startMock({
      'POST /v1/imports': (_q, res) => json(res, 201, { import: imp }),
      'POST /v1/imports/:id/validate': (_q, res) => json(res, 200, { import: { ...imp, state: 'ready', warnings: [] } }),
      'POST /v1/imports/:id/publish': (_q, res) => json(res, 200, { import: { ...imp, state: 'published', url: 'https://x.test/' } }),
      'GET /v1/imports/:id/status': (_q, res) => json(res, 200, { import: { ...imp, state: 'published' } }),
      'GET /v1/projects/:id/analytics': (_q, res) => json(res, 200, { project_id: 'prj_1', from: '2026-12-01', to: '2026-12-13', totals: { views: 10 } }),
      'GET /v1/projects/:id/leads': (_q, res) => json(res, 200, { data: [{ id: 'lead_1' }], next_cursor: null }),
      'POST /v1/projects/:id/versions': (_q, res) => json(res, 201, { version: { id: 'ver_2', state: 'validating' } }),
    });
    const c = client(mock.url);
    expect((await c.createImport({ provider: 'claude', format: 'html' })).id).toBe('imp_1');
    expect((await c.validateImport('imp_1', { html: '<p>x</p>' })).state).toBe('ready');
    expect((await c.publishImport('imp_1', { visibility: 'unlisted' }, 'idem-imp')).url).toBe('https://x.test/');
    expect((await c.getImportStatus('imp_1')).state).toBe('published');
    expect((await c.getAnalytics('prj_1', { from: '2026-12-01', to: '2026-12-13' })).totals.views).toBe(10);
    expect((await c.getLeads('prj_1')).data).toHaveLength(1);
    expect((await c.createVersion('prj_1', { kind: 'html', html: '<h1>x</h1>' })).id).toBe('ver_2');
    expect(mock.calls.find((x) => x.path === '/v1/imports/imp_1/publish')!.headers['idempotency-key']).toBe('idem-imp');
  });
});
