import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { unzipSync, zipSync } from 'fflate';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { collectDirectory, exclusionReason, sanitizeZip, zipFiles } from '../src/bundle.js';
import { runCli } from '../src/cli.js';
import { json, project, startMock } from './mock-server.js';

let tmp: string;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'oneclasp-cli-'));
});
afterAll(() => rm(tmp, { recursive: true, force: true }));

let mock: Awaited<ReturnType<typeof startMock>> | undefined;
afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

function io(env: Record<string, string | undefined> = {}) {
  const o = { out: '', err: '' };
  return {
    o,
    io: {
      stdout: (s: string) => void (o.out += s),
      stderr: (s: string) => void (o.err += s),
      env: { ONECLASP_CONFIG_DIR: path.join(tmp, 'cfg'), ...env },
      clientOptions: { retryBaseMs: 1, sleep: async () => {} },
      pollIntervalMs: 1,
    },
  };
}

async function makeSite(): Promise<string> {
  const dir = path.join(tmp, `site-${Math.random().toString(36).slice(2)}`);
  await mkdir(path.join(dir, 'assets'), { recursive: true });
  await mkdir(path.join(dir, '.git'), { recursive: true });
  await mkdir(path.join(dir, 'node_modules', 'x'), { recursive: true });
  await writeFile(path.join(dir, 'index.html'), '<h1>hi</h1>');
  await writeFile(path.join(dir, 'assets', 'app.js'), 'console.log(1)');
  await writeFile(path.join(dir, '.env'), 'SECRET=1');
  await writeFile(path.join(dir, '.env.production'), 'SECRET=2');
  await writeFile(path.join(dir, 'server.pem'), 'pem');
  await writeFile(path.join(dir, 'tls.key'), 'key');
  await writeFile(path.join(dir, 'id_rsa'), 'ssh');
  await writeFile(path.join(dir, '.git', 'config'), 'git');
  await writeFile(path.join(dir, 'node_modules', 'x', 'index.js'), 'x');
  return dir;
}

describe('secret-file exclusion', () => {
  it('exclusionReason covers the required patterns', () => {
    for (const p of ['.env', '.env.local', 'a/.env.production', '.git/config', 'node_modules/a/b.js', 'certs/server.pem', 'x.key', 'id_rsa', 'home/id_ed25519']) {
      expect(exclusionReason(p), p).not.toBeNull();
    }
    for (const p of ['index.html', 'env.js', 'keys.json', 'id_rsa.pub', 'docs/key-points.md']) expect(exclusionReason(p), p).toBeNull();
  });

  it('directory zip excludes secrets and VCS/deps', async () => {
    const dir = await makeSite();
    const b = await collectDirectory(dir);
    const names = Object.keys(unzipSync(zipFiles(b.files))).sort();
    expect(names).toEqual(['assets/app.js', 'index.html']);
    expect(b.excluded.map((e) => e.path).sort()).toEqual(['.env', '.env.production', '.git/', 'id_rsa', 'node_modules/', 'server.pem', 'tls.key']);
  });

  it('zipping is deterministic', async () => {
    const dir = await makeSite();
    const a = zipFiles((await collectDirectory(dir)).files);
    const b = zipFiles((await collectDirectory(dir)).files);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it('existing zips are re-checked and secrets stripped', () => {
    const z = zipSync({ 'index.html': new TextEncoder().encode('x'), '.env': new TextEncoder().encode('S=1'), 'deploy/id_rsa': new Uint8Array([1]) });
    const s = sanitizeZip(z);
    expect(Object.keys(unzipSync(s.zip))).toEqual(['index.html']);
    expect(s.excluded.map((e) => e.path).sort()).toEqual(['.env', 'deploy/id_rsa']);
  });
});

describe('[PUB-P08-04] CLI', () => {
  it('login stores the key with 0600 and never echoes it', async () => {
    const { o, io: i } = io();
    const key = 'plk_live_SUPERSECRETVALUE123456';
    expect(await runCli(['login', '--key', key], i)).toBe(0);
    expect(o.out + o.err).not.toContain(key);
    expect(o.out + o.err).not.toContain('SUPERSECRET');
    const file = path.join(tmp, 'cfg', 'config.json');
    expect(JSON.parse(await readFile(file, 'utf8')).apiKey).toBe(key);
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('login reads the key from stdin when --key is omitted', async () => {
    const { io: i } = io({ ONECLASP_CONFIG_DIR: path.join(tmp, 'cfg-stdin') });
    expect(await runCli(['login'], { ...i, readStdin: async () => 'plk_test_fromstdin_0123456\n' })).toBe(0);
    expect(JSON.parse(await readFile(path.join(tmp, 'cfg-stdin', 'config.json'), 'utf8')).apiKey).toBe('plk_test_fromstdin_0123456');
  });

  function deployMock() {
    return startMock({
      'POST /v1/uploads': (_q, res) => json(res, 201, { upload_id: 'upl_9', upload_url: `${mock!.url}/signed/upl_9`, method: 'PUT', headers: { 'content-type': 'application/zip' } }),
      'PUT /signed/upl_9': (_q, res) => { res.writeHead(200); res.end(); },
      'POST /v1/uploads/:id/complete': (_q, res) => json(res, 202, { upload_id: 'upl_9', state: 'scanning' }),
      'GET /v1/uploads/:id': (_q, res) => json(res, 200, { upload_id: 'upl_9', state: 'approved' }),
      'POST /v1/projects': (_q, res) => json(res, 201, { project: project(), version: { id: 'ver_9', state: 'approved' } }),
      'POST /v1/projects/:id/publish': (_q, res) => json(res, 200, { project: project({ status: 'published' }), url: 'https://abc.content.test/' }),
    });
  }

  it('deploy <dir> without --publish creates a draft only, and the uploaded zip has no secrets', async () => {
    mock = await deployMock();
    const dir = await makeSite();
    const { o, io: i } = io({ ONECLASP_API_KEY: 'plk_test_0123456789abcdef', ONECLASP_API_URL: mock.url });
    const code = await runCli(['deploy', dir, '--visibility', 'public', '--json'], i);
    expect(code).toBe(0);
    expect(mock.calls.some((c) => c.path.endsWith('/publish'))).toBe(false);
    expect(JSON.parse(o.out).published).toBe(false);
    expect(o.err).toContain('excluded .env');
    expect(o.err).toContain('without --publish');
    const put = mock.calls.find((c) => c.path.startsWith('/signed/'))!;
    expect(Object.keys(unzipSync(new Uint8Array(put.body))).sort()).toEqual(['assets/app.js', 'index.html']);
    const created = JSON.parse(mock.calls.find((c) => c.path === '/v1/projects')!.body.toString());
    expect(created.confirm_public).toBeUndefined();
  });

  it('deploy --publish publishes with idempotency key and prints the live URL', async () => {
    mock = await deployMock();
    const dir = await makeSite();
    const { o, io: i } = io({ ONECLASP_API_KEY: 'plk_test_0123456789abcdef', ONECLASP_API_URL: mock.url });
    expect(await runCli(['deploy', dir, '--publish', '--slug', 'my-site'], i)).toBe(0);
    expect(o.out).toContain('live: https://abc.content.test/');
    const pub = mock.calls.find((c) => c.path.endsWith('/publish'))!;
    expect(pub.headers['idempotency-key']).toBeTruthy();
    expect(JSON.parse(pub.body.toString())).toMatchObject({ expected_version: 3, version_id: 'ver_9' });
  });

  it('delete refuses without --yes (exit 2, no request)', async () => {
    mock = await startMock({ 'DELETE /v1/projects/:id': (_q, res) => json(res, 200, { project_id: 'prj_1', state: 'deleted' }) });
    const { o, io: i } = io({ ONECLASP_API_KEY: 'plk_test_0123456789abcdef', ONECLASP_API_URL: mock.url });
    expect(await runCli(['delete', 'prj_1'], i)).toBe(2);
    expect(o.err).toContain('--yes');
    expect(mock.calls.length).toBe(0);
    expect(await runCli(['delete', 'prj_1', '--yes', '--json'], i)).toBe(0);
    expect(JSON.parse(o.out).state).toBe('deleted');
  });

  it('API errors exit 1 with the code; --json emits an error object', async () => {
    mock = await startMock({ 'GET /v1/usage': (_q, res) => json(res, 401, { error: { code: 'unauthorized', message: 'bad key', requestId: 'req_u' } }) });
    const { o, io: i } = io({ ONECLASP_API_KEY: 'plk_test_0123456789abcdef', ONECLASP_API_URL: mock.url });
    expect(await runCli(['usage', '--json'], i)).toBe(1);
    expect(JSON.parse(o.out)).toEqual({ error: { code: 'unauthorized', status: 401, message: 'bad key', requestId: 'req_u', retryAfter: null } });
    const h = io({ ONECLASP_API_KEY: 'plk_test_0123456789abcdef', ONECLASP_API_URL: mock.url });
    expect(await runCli(['usage'], h.io)).toBe(1);
    expect(h.o.err).toContain('error [unauthorized 401]: bad key (request req_u)');
  });

  it('list, rollback, status and usage', async () => {
    mock = await startMock({
      'GET /v1/projects': (_q, res) => json(res, 200, { data: [project({ id: 'p1' }), project({ id: 'p2' })], next_cursor: null }),
      'POST /v1/projects/:id/rollback': (_q, res) => json(res, 200, { project: project(), url: 'https://r.test/' }),
      'GET /v1/usage': (_q, res) => json(res, 200, { plan: 'free', limits: { storage_bytes: 100 }, used: { storage_bytes: 5 } }),
    });
    const env = { ONECLASP_API_KEY: 'plk_test_0123456789abcdef', ONECLASP_API_URL: mock.url };
    let t = io(env);
    expect(await runCli(['list', '--json'], t.io)).toBe(0);
    expect(JSON.parse(t.o.out).map((p: { id: string }) => p.id)).toEqual(['p1', 'p2']);
    t = io(env);
    expect(await runCli(['rollback', 'p1', 'ver_1'], t.io)).toBe(0);
    expect(t.o.out).toContain('https://r.test/');
    t = io(env);
    expect(await runCli(['usage'], t.io)).toBe(0);
    expect(t.o.out).toContain('storage_bytes');
    t = io(env);
    expect(await runCli(['status'], t.io)).toBe(0);
    expect(t.o.out).toContain('plan: free');
    expect(t.o.out).not.toContain('plk_test');
  });

  it('not logged in -> usage error', async () => {
    const { o, io: i } = io({ ONECLASP_CONFIG_DIR: path.join(tmp, 'empty') });
    expect(await runCli(['usage'], i)).toBe(2);
    expect(o.err).toContain('not logged in');
  });
});
