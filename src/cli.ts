#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { collectDirectory, mimeFor, sanitizeZip, zipFiles } from './bundle.js';
import { OneClaspClient } from './client.js';
import { configFile, readConfig, writeConfig } from './config.js';
import { OneClaspApiError } from './errors.js';
import type { Visibility } from './schemas.js';

export interface CliIO {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  env: Record<string, string | undefined>;
  readStdin?: () => Promise<string>;
  /** Test hook to inject a fetch / speed up retries. */
  clientOptions?: Partial<ConstructorParameters<typeof OneClaspClient>[0]>;
  pollIntervalMs?: number;
}

const DEFAULT_BASE_URL = 'https://app.oneclasp.com';
const HELP = `oneclasp — publish files, HTML and static sites

Usage:
  oneclasp login [--key <key>] [--base-url <url>]   store an API key (reads stdin when --key is omitted)
  oneclasp deploy <dir|file|zip> [--project <id>] [--slug <s>] [--title <t>]
                [--visibility public|unlisted|restricted] [--publish]
  oneclasp status [uploadId]
  oneclasp list [--status <s>] [--limit <n>]
  oneclasp publish <project> [--version <id>]
  oneclasp rollback <project> <version>
  oneclasp usage
  oneclasp delete <project> --yes
  oneclasp mcp                                      local MCP server, so an AI tool can publish a folder

Global: --json  machine-readable output   --base-url <url>
Nothing becomes publicly live unless you pass --publish.`;

class UsageError extends Error {}

export async function runCli(argv: string[], io: CliIO): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: 'boolean', default: false },
        key: { type: 'string' },
        'base-url': { type: 'string' },
        project: { type: 'string' },
        slug: { type: 'string' },
        title: { type: 'string' },
        visibility: { type: 'string' },
        publish: { type: 'boolean', default: false },
        version: { type: 'string' },
        status: { type: 'string' },
        limit: { type: 'string' },
        yes: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    io.stderr(`${(err as Error).message}\n\n${HELP}\n`);
    return 2;
  }
  const { values: v, positionals } = parsed;
  const [cmd, ...args] = positionals;
  const json = v.json === true;
  const out = (human: string, data: unknown) => io.stdout(json ? `${JSON.stringify(data, null, 2)}\n` : `${human}\n`);
  const warn = (s: string) => io.stderr(`warning: ${s}\n`);

  if (!cmd || v.help) {
    io.stdout(`${HELP}\n`);
    return cmd || v.help ? 0 : 2;
  }

  try {
    if (cmd === 'login') {
      let key = v.key;
      if (key === undefined) {
        if (!io.readStdin) throw new UsageError('pass --key <key> or pipe the key on stdin');
        key = (await io.readStdin()).trim();
      }
      if (!key || /\s/.test(key) || key.length < 16) throw new UsageError('that does not look like a valid API key');
      const existing = await readConfig(io.env);
      const file = await writeConfig({ ...existing, apiKey: key, baseUrl: v['base-url'] ?? existing.baseUrl }, io.env);
      // Never echo the key, not even partially.
      out(`API key saved to ${file}`, { ok: true, configFile: file });
      return 0;
    }

    const cfg = await readConfig(io.env);
    const apiKey = io.env.ONECLASP_API_KEY ?? cfg.apiKey;
    const baseUrl = v['base-url'] ?? io.env.ONECLASP_API_URL ?? cfg.baseUrl ?? DEFAULT_BASE_URL;
    if (!apiKey) throw new UsageError(`not logged in: run \`oneclasp login\` or set ONECLASP_API_KEY (config: ${configFile(io.env)})`);
    const client = new OneClaspClient({ baseUrl, apiKey, ...io.clientOptions });

    if (cmd === 'mcp') {
      const { serveMcp } = await import('./mcp.js');
      await serveMcp({ ...io, env: { ...io.env, ONECLASP_API_KEY: apiKey, ONECLASP_API_URL: baseUrl } });
      return 0;
    }

    switch (cmd) {
      case 'deploy':
        return await deploy(client, args[0], v, io, out, warn);
      case 'status': {
        if (args[0]) {
          const u = await client.getUpload(args[0]);
          out(`upload ${u.upload_id}: ${u.state ?? 'unknown'}${u.error_code ? ` (${u.error_code})` : ''}`, u);
        } else {
          const usage = await client.getUsage();
          out(`api: ${baseUrl}\nplan: ${usage.plan}\nkey: configured`, { baseUrl, keyConfigured: true, usage });
        }
        return 0;
      }
      case 'list': {
        const limit = v.limit ? Number(v.limit) : 100;
        if (!Number.isInteger(limit) || limit < 1) throw new UsageError('--limit must be a positive integer');
        const rows = [];
        for await (const p of client.listProjects({ status: v.status })) {
          rows.push(p);
          if (rows.length >= limit) break;
        }
        out(rows.map((p) => `${p.id}  ${p.status.padEnd(10)} ${p.visibility.padEnd(10)} ${p.slug}${p.url ? `  ${p.url}` : ''}`).join('\n') || '(no projects)', rows);
        return 0;
      }
      case 'publish': {
        const id = need(args[0], 'publish <project>');
        const { project } = await client.getProject(id);
        const r = await client.publish(id, { expectedVersion: project.lock_version ?? 0, versionId: v.version, confirmPublic: project.visibility === 'public' });
        out(`published: ${r.url}`, r);
        return 0;
      }
      case 'rollback': {
        const id = need(args[0], 'rollback <project> <version>');
        const ver = need(args[1], 'rollback <project> <version>');
        const r = await client.rollback(id, ver);
        out(`rolled back; live: ${r.url}`, r);
        return 0;
      }
      case 'usage': {
        const u = await client.getUsage();
        const lines = Object.keys(u.limits).map((k) => `${k.padEnd(18)} ${u.used[k] ?? 0} / ${u.limits[k] ?? 'unlimited'}`);
        out(`plan: ${u.plan}\n${lines.join('\n')}`, u);
        return 0;
      }
      case 'delete': {
        const id = need(args[0], 'delete <project> --yes');
        if (!v.yes) throw new UsageError('refusing to delete without --yes (access is revoked immediately; purge follows the grace window)');
        const r = await client.deleteProject(id, { confirm: true });
        out(`deleted ${r.project_id} (${r.state})`, r);
        return 0;
      }
      default:
        throw new UsageError(`unknown command: ${cmd}`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      if (json) io.stdout(`${JSON.stringify({ error: { code: 'usage', message: err.message } })}\n`);
      else io.stderr(`error: ${err.message}\n`);
      return 2;
    }
    if (err instanceof OneClaspApiError) {
      const e = { code: err.code, status: err.status, message: err.message, requestId: err.requestId, retryAfter: err.retryAfter };
      if (json) io.stdout(`${JSON.stringify({ error: e })}\n`);
      else io.stderr(`error [${err.code}${err.status ? ` ${err.status}` : ''}]: ${err.message}${err.requestId ? ` (request ${err.requestId})` : ''}\n`);
      return 1;
    }
    io.stderr(`error: ${(err as Error).message}\n`);
    return 1;
  }
}

function need(v: string | undefined, usage: string): string {
  if (!v) throw new UsageError(`usage: oneclasp ${usage}`);
  return v;
}

const TERMINAL_OK = new Set(['approved', 'ready', 'clean']);
const TERMINAL_BAD = new Set(['rejected', 'failed', 'cancelled', 'expired', 'infected']);

async function deploy(
  client: OneClaspClient,
  target: string | undefined,
  v: Record<string, string | boolean | undefined>,
  io: CliIO,
  out: (h: string, d: unknown) => void,
  warn: (s: string) => void,
): Promise<number> {
  const input = need(target, 'deploy <dir|file|zip>');
  const visibility = (v.visibility as string | undefined) ?? 'unlisted';
  if (!['public', 'unlisted', 'restricted'].includes(visibility)) throw new UsageError('--visibility must be public, unlisted or restricted');
  const doPublish = v.publish === true;
  if (visibility === 'public' && !doPublish) warn('--visibility public without --publish: a draft is created; nothing goes live');

  const st = await stat(input).catch(() => null);
  if (!st) throw new UsageError(`no such file or directory: ${input}`);
  let bytes: Uint8Array;
  let name: string;
  let type: string;
  let projectType: 'website' | 'html' | 'file';
  if (st.isDirectory()) {
    const b = await collectDirectory(input);
    for (const e of b.excluded) warn(`excluded ${e.path} (${e.reason})`);
    for (const l of b.skippedLinks) warn(`skipped symlink ${l}`);
    if (b.files.size === 0) throw new UsageError('nothing to deploy (directory is empty after exclusions)');
    if (!b.files.has('index.html')) warn('no index.html at the root; the server may reject the site');
    bytes = zipFiles(b.files);
    name = `${path.basename(path.resolve(input)) || 'site'}.zip`;
    type = 'application/zip';
    projectType = 'website';
  } else {
    const raw = new Uint8Array(await readFile(input));
    name = path.basename(input);
    type = mimeFor(name);
    if (type === 'application/zip') {
      const s = sanitizeZip(raw);
      for (const e of s.excluded) warn(`excluded ${e.path} from zip (${e.reason})`);
      bytes = s.zip;
      projectType = 'website';
    } else {
      bytes = raw;
      projectType = type === 'text/html' ? 'html' : 'file';
    }
  }

  const projectId = v.project as string | undefined;
  const upload = await client.createUpload({ name, type, size: bytes.byteLength, projectId });
  let lastPct = -1;
  await client.uploadFile(upload, bytes, (sent, total) => {
    const pct = total ? Math.floor((sent / total) * 100) : 100;
    if (!(v.json as boolean) && pct !== lastPct && pct % 25 === 0) io.stderr(`uploading ${pct}%\n`);
    lastPct = pct;
  });
  let u = await client.completeUpload(upload.upload_id);
  const interval = io.pollIntervalMs ?? 1500;
  for (let i = 0; i < 400 && !TERMINAL_OK.has(u.state ?? '') && !TERMINAL_BAD.has(u.state ?? ''); i++) {
    await new Promise((r) => setTimeout(r, interval));
    u = await client.getUpload(upload.upload_id);
  }
  if (!TERMINAL_OK.has(u.state ?? '')) {
    throw new OneClaspApiError({ status: 0, code: u.error_code ?? 'upload_not_approved', message: `upload ended in state ${u.state ?? 'unknown'}` });
  }

  let project;
  let versionId: string | undefined;
  if (projectId) {
    const ver = await client.createVersion(projectId, { kind: 'static', uploadId: upload.upload_id });
    versionId = ver.id;
    project = (await client.getProject(projectId)).project;
  } else {
    const env = await client.createProject({
      title: (v.title as string | undefined) ?? name.replace(/\.zip$/, ''),
      type: projectType,
      visibility: visibility as Visibility,
      slug: v.slug as string | undefined,
      uploadId: upload.upload_id,
      confirmPublic: visibility === 'public' && doPublish ? true : undefined,
    });
    project = env.project;
    versionId = env.version?.id;
  }

  if (!doPublish) {
    out(`draft ready: project ${project.id} (version ${versionId ?? 'pending'}). Run \`oneclasp publish ${project.id}\` to go live.`, {
      project, versionId, published: false,
    });
    return 0;
  }
  const r = await client.publish(project.id, { expectedVersion: project.lock_version ?? 0, versionId, confirmPublic: visibility === 'public' });
  out(`live: ${r.url}`, { ...r, published: true });
  return 0;
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    process.stderr.write('Paste API key, then press Enter: ');
    // Disable echo: raw mode reads characters without printing them.
    process.stdin.setRawMode?.(true);
    return await new Promise<string>((resolve) => {
      let buf = '';
      process.stdin.setEncoding('utf8');
      const onData = (c: string) => {
        for (const ch of c) {
          if (ch === '\r' || ch === '\n' || ch === '\u0004') {
            process.stdin.setRawMode?.(false);
            process.stdin.off('data', onData);
            process.stdin.pause();
            process.stderr.write('\n');
            return resolve(buf);
          }
          if (ch === '\u0003') process.exit(130);
          buf += ch;
        }
      };
      process.stdin.on('data', onData);
      process.stdin.resume();
    });
  }
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** npm starts the command through a link, so the link has to be followed before comparing. */
function startedDirectly(): boolean {
  try {
    return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (startedDirectly()) {
  runCli(process.argv.slice(2), {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
    env: process.env,
    readStdin: readAllStdin,
  }).then((code) => {
    process.exitCode = code;
  });
}
