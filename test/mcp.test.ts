import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildLocalServer } from '../src/mcp.js';
import { json, project, startMock } from './mock-server.js';

const ID = '6f1d3c1e-1b1f-4c7a-9a55-0f6f0d4c2a11';
let root: string;
let mock: Awaited<ReturnType<typeof startMock>> | undefined;
beforeAll(async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'oneclasp-mcp-'));
  root = path.join(tmp, 'work');
  await mkdir(path.join(root, 'dist'), { recursive: true });
  await writeFile(path.join(root, 'dist', 'index.html'), '<h1>hi</h1>');
  await writeFile(path.join(root, 'dist', '.env'), 'SECRET=1');
  await writeFile(path.join(tmp, 'private.txt'), 'mine');
});
afterAll(() => rm(path.dirname(root), { recursive: true, force: true }));
afterEach(async () => { await mock?.close(); mock = undefined; });

async function start(visibility = 'unlisted') {
  const api = await startMock({
    'POST /v1/uploads': (_q, res) => json(res, 201, { upload_id: 'upl_9', upload_url: `${api.url}/signed/upl_9`, method: 'PUT', headers: {}, expires_at: '2030-01-01T00:00:00Z' }),
    'PUT /signed/upl_9': (_q, res) => { res.writeHead(200); res.end(); },
    'POST /v1/uploads/:id/complete': (_q, res) => json(res, 202, { upload_id: 'upl_9', state: 'approved' }),
    'POST /v1/projects': (_q, res) => json(res, 201, { project: project({ id: ID }), version: { id: 'ver_9', state: 'approved' } }),
    'GET /v1/projects': (_q, res) => json(res, 200, { data: [project({ id: ID, visibility })], next_cursor: null }),
    'GET /v1/projects/:id': (_q, res) => json(res, 200, { project: project({ id: ID, visibility }) }),
    'POST /v1/projects/:id/publish': (_q, res) => json(res, 200, { project: project({ id: ID, status: 'published' }), url: 'https://abc.content.test/' }),
  });
  mock = api;
  const io = { stdout: () => { throw new Error('standard output belongs to the protocol'); }, stderr: () => undefined, env: { ONECLASP_CONFIG_DIR: root, ONECLASP_API_KEY: 'plk_test_0123456789abcdef', ONECLASP_API_URL: api.url }, pollIntervalMs: 1 };
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([buildLocalServer(io, root).connect(a), client.connect(b)]);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { bad: !!r.isError, text: r.content.map((c) => c.text).join('\n') };
  };
}

describe('oneclasp mcp', () => {
  it('deploys a folder as a draft and says which secrets it left out', async () => {
    const call = await start();
    const r = await call('deploy_folder', { path: 'dist', title: 'Site' });
    expect(r.bad).toBe(false);
    expect(r.text).toContain('"published": false');
    expect(r.text).toContain('excluded .env');
    expect(mock!.calls.some((c) => c.path.endsWith('/publish'))).toBe(false);
  });

  it('never reads outside its folder', async () => {
    const call = await start();
    for (const p of ['../private.txt', path.join(path.dirname(root), 'private.txt'), '..']) {
      const r = await call('deploy_folder', { path: p });
      expect([p, r.bad]).toEqual([p, true]);
      expect(r.text).toContain('is outside');
    }
    expect(mock!.calls).toHaveLength(0);
  });

  it('asks before a public project goes live', async () => {
    const call = await start('public');
    const no = await call('publish_project', { project_id: ID });
    expect(no.bad).toBe(true);
    expect(no.text).toContain('Ask the user first');
    expect(mock!.calls.some((c) => c.path.endsWith('/publish'))).toBe(false);
    expect((await call('publish_project', { project_id: ID, confirm_public: true })).text).toContain('https://abc.content.test/');
  });
});
