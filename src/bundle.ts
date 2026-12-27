import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { unzipSync, zipSync, type Zippable } from 'fflate';

/** Why a path is never uploaded. Returns null when the file is allowed. */
export function exclusionReason(relPath: string): string | null {
  const segs = relPath.split('/');
  const base = segs[segs.length - 1] ?? '';
  if (segs.includes('.git')) return 'git metadata';
  if (segs.includes('node_modules')) return 'node_modules';
  if (/^\.env/i.test(base)) return 'environment file';
  if (/\.(pem|key|p12|pfx)$/i.test(base)) return 'private key / certificate';
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/i.test(base) && !base.endsWith('.pub')) return 'SSH private key';
  if (/^\.npmrc$|^\.pypirc$|^\.netrc$/i.test(base)) return 'credentials file';
  return null;
}

export interface BundleResult {
  files: Map<string, Uint8Array>;
  excluded: Array<{ path: string; reason: string }>;
  skippedLinks: string[];
}

export interface BundleLimits {
  maxFiles?: number;
  maxBytes?: number;
}

/** Walks a directory (never following symlinks) and collects uploadable files. */
export async function collectDirectory(root: string, limits: BundleLimits = {}): Promise<BundleResult> {
  const maxFiles = limits.maxFiles ?? 5000;
  const maxBytes = limits.maxBytes ?? 200 * 1024 * 1024;
  const files = new Map<string, Uint8Array>();
  const excluded: BundleResult['excluded'] = [];
  const skippedLinks: string[] = [];
  let total = 0;

  async function walk(dir: string, rel: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const reason = exclusionReason(r);
      if (reason) {
        excluded.push({ path: e.isDirectory() ? `${r}/` : r, reason });
        continue;
      }
      const full = path.join(dir, e.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        skippedLinks.push(r);
        continue;
      }
      if (st.isDirectory()) await walk(full, r);
      else if (st.isFile()) {
        total += st.size;
        if (files.size + 1 > maxFiles) throw new Error(`too many files (max ${maxFiles})`);
        if (total > maxBytes) throw new Error(`bundle too large (max ${maxBytes} bytes)`);
        files.set(r, new Uint8Array(await readFile(full)));
      }
    }
  }
  await walk(path.resolve(root), '');
  return { files, excluded, skippedLinks };
}

/** Deterministic zip (sorted paths, fixed mtime) so identical trees produce identical bytes. */
export function zipFiles(files: Map<string, Uint8Array>): Uint8Array {
  const z: Zippable = {};
  for (const p of [...files.keys()].sort()) z[p] = [files.get(p)!, { mtime: new Date('2000-01-01T00:00:00Z'), level: 6 }];
  return zipSync(z);
}

/** Re-checks an existing zip; strips secret files (returning a new archive) when any are present. */
export function sanitizeZip(buf: Uint8Array): { zip: Uint8Array; excluded: Array<{ path: string; reason: string }> } {
  const entries = unzipSync(buf);
  const excluded: Array<{ path: string; reason: string }> = [];
  const keep = new Map<string, Uint8Array>();
  for (const [p, data] of Object.entries(entries)) {
    if (p.endsWith('/')) continue;
    const reason = exclusionReason(p.replace(/\\/g, '/'));
    if (reason) excluded.push({ path: p, reason });
    else keep.set(p, data);
  }
  return { zip: excluded.length ? zipFiles(keep) : buf, excluded };
}

const MIME: Record<string, string> = {
  html: 'text/html', htm: 'text/html', pdf: 'application/pdf', zip: 'application/zip', png: 'image/png', jpg: 'image/jpeg',
  jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', mp4: 'video/mp4', webm: 'video/webm',
  mp3: 'audio/mpeg', wav: 'audio/wav', txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
export function mimeFor(name: string): string {
  return MIME[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}
