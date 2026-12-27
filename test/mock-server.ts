import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Recorded {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

type Handler = (req: Recorded, res: ServerResponse) => void | Promise<void>;

/** Tiny mock of the OneClasp API on an ephemeral port. Routes are `"METHOD /path"` with `:param` segments. */
export async function startMock(routes: Record<string, Handler>) {
  const calls: Recorded[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rec: Recorded = { method: req.method ?? 'GET', path: req.url ?? '/', headers: req.headers, body: Buffer.concat(chunks) };
      calls.push(rec);
      const pathname = rec.path.split('?')[0]!;
      for (const [key, h] of Object.entries(routes)) {
        const [m, pattern] = key.split(' ');
        const re = new RegExp(`^${pattern!.replace(/:[a-z]+/g, '[^/]+')}$`);
        if (m === rec.method && re.test(pathname)) {
          void Promise.resolve(h(rec, res)).catch((e) => {
            res.writeHead(500);
            res.end(String(e));
          });
          return;
        }
      }
      json(res, 404, { error: { code: 'not_found', message: `no mock for ${rec.method} ${pathname}`, requestId: 'req_mock' } });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

export function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req_123', ...headers });
  res.end(JSON.stringify(body));
}

export const project = (over: Record<string, unknown> = {}) => ({
  id: 'prj_1', slug: 'abc123def456', title: 'Site', type: 'website', status: 'ready', visibility: 'unlisted',
  active_version_id: null, lock_version: 3, url: null, ...over,
});
