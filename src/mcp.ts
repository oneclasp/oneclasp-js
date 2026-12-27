// `oneclasp mcp`: a local MCP server over stdio. The hosted server cannot see files on this computer; this one can, but
// only inside the folder it was started in (or ONECLASP_ROOT).
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { runCli, type CliIO } from './cli.js';

/** The real path of `asked`, or an error when it is outside `root`, also through a link. */
export async function insideRoot(root: string, asked: string): Promise<string> {
  const base = await realpath(root);
  const full = await realpath(path.resolve(base, asked)).catch(() => null);
  if (!full) throw new Error(`No such file or folder: ${asked}`);
  const rel = path.relative(base, full);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`${asked} is outside ${base}. Start the server in that folder, or set ONECLASP_ROOT.`);
  return full;
}

export function buildLocalServer(io: CliIO, root = io.env.ONECLASP_ROOT ?? process.cwd()): McpServer {
  const server = new McpServer(
    { name: 'oneclasp-local', title: 'OneClasp (this computer)', version: '0.1.0' },
    { instructions: 'Publishes files and built sites from this computer. deploy_folder makes a draft that nobody can open. Call publish_project only when the user asks to go live, and set confirm_public only when they agreed to a public page.' },
  );
  /** Every tool is one command with --json, so both behave the same. */
  const run = async (args: string[]): Promise<CallToolResult> => {
    let out = '';
    let notes = '';
    const code = await runCli([...args, '--json'], { ...io, stdout: (s) => (out += s), stderr: (s) => (notes += s) });
    return { isError: code !== 0, content: [{ type: 'text', text: out.trim() || notes.trim() }, ...(out && notes ? [{ type: 'text' as const, text: notes.trim() }] : [])] };
  };
  const safely = async (work: () => Promise<CallToolResult>): Promise<CallToolResult> => work().catch((e: unknown) => ({ isError: true, content: [{ type: 'text', text: (e as Error).message }] }));

  server.registerTool('deploy_folder', {
    title: 'Deploy a folder or file',
    description: 'Uploads a built site (dist, build, out), a ZIP or one file as a draft. Nobody can open a draft. Secrets such as .env files and private keys are left out. Pass project_id to add a new version to an existing project.',
    inputSchema: { path: z.string().min(1).describe('Relative to the folder this server runs in'), title: z.string().max(200).optional(), project_id: z.uuid().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, (a) => safely(async () => run(['deploy', await insideRoot(root, a.path), ...(a.title ? [`--title=${a.title}`] : []), ...(a.project_id ? [`--project=${a.project_id}`] : [])])));

  server.registerTool('publish_project', {
    title: 'Publish a project',
    description: 'Makes the newest version of a project live. Only when the user asked for it.',
    inputSchema: { project_id: z.uuid(), version_id: z.uuid().optional(), confirm_public: z.boolean().optional().describe('Needed when the project is public: true only if the user agreed') },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, (a) => safely(async () => {
    const shown = await run(['list', '--limit', '1000']);
    if (shown.isError) return shown;
    const first = shown.content[0];
    const project = (JSON.parse(first?.type === 'text' ? first.text : '[]') as { id: string; visibility: string }[]).find((p) => p.id === a.project_id);
    if (!project) throw new Error('There is no such project in this workspace.');
    if (project.visibility === 'public' && a.confirm_public !== true) throw new Error('This project is public. Ask the user first, then pass confirm_public: true.');
    return run(['publish', a.project_id, ...(a.version_id ? ['--version', a.version_id] : [])]);
  }));

  server.registerTool('list_projects', { title: 'List projects', description: 'Projects in the workspace, newest change first.', inputSchema: { limit: z.number().int().min(1).max(200).optional() }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } }, (a) => safely(() => run(['list', '--limit', String(a.limit ?? 50)])));
  server.registerTool('get_usage', { title: 'Usage and limits', description: 'The plan, what is used and what is left.', inputSchema: {}, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } }, () => safely(() => run(['usage'])));
  return server;
}

/** Runs until the client closes the connection. Standard output belongs to the protocol, so notes go to standard error. */
export async function serveMcp(io: CliIO, transport: Transport = new StdioServerTransport()): Promise<void> {
  const server = buildLocalServer(io);
  const closed = new Promise<void>((resolve) => { server.server.onclose = resolve; });
  if (transport instanceof StdioServerTransport) process.stdin.once('end', () => void server.close());
  await server.connect(transport);
  await closed;
}
