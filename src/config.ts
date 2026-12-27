import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface CliConfig {
  apiKey?: string;
  baseUrl?: string;
}

/** OS config dir: %APPDATA%\oneclasp, ~/Library/Application Support/oneclasp, $XDG_CONFIG_HOME/oneclasp. */
export function configDir(env: Record<string, string | undefined> = process.env): string {
  if (env.ONECLASP_CONFIG_DIR) return env.ONECLASP_CONFIG_DIR;
  if (process.platform === 'win32') return path.join(env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'oneclasp');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'oneclasp');
  return path.join(env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'oneclasp');
}

export const configFile = (env?: Record<string, string | undefined>) => path.join(configDir(env), 'config.json');

export async function readConfig(env?: Record<string, string | undefined>): Promise<CliConfig> {
  try {
    return JSON.parse(await readFile(configFile(env), 'utf8')) as CliConfig;
  } catch {
    return {};
  }
}

/** Writes the config with 0600 (owner-only) where the OS supports POSIX modes. */
export async function writeConfig(cfg: CliConfig, env?: Record<string, string | undefined>): Promise<string> {
  const file = configFile(env);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  await chmod(file, 0o600).catch(() => undefined);
  return file;
}
