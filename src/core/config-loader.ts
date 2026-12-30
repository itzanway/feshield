import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ConfigError, parseConfigText, resolveConfig, type ConfigLayer, type RepoGuardConfig } from './config.js';
import { readBlob } from './git.js';

export const CONFIG_FILES = ['.repoguard.yml', '.repoguard.yaml'];

/**
 * Where the enforcement policy is read from. In CI it must be the base commit, so a pull request
 * cannot relax the rules it is checked against.
 */
export type ConfigSource = { kind: 'commit'; sha: string } | { kind: 'worktree' } | { kind: 'file'; path: string };

export interface LoadedConfig {
  config: RepoGuardConfig;
  sources: string[];
  notes: string[];
}

function reader(root: string, source: ConfigSource): (p: string) => Promise<string | undefined> {
  if (source.kind === 'commit') return async (p) => readBlob(root, source.sha, p);
  return async (p) => {
    const abs = path.resolve(root, p);
    try {
      return await fs.readFile(abs, 'utf8');
    } catch {
      return undefined;
    }
  };
}

async function loadChain(read: (p: string) => Promise<string | undefined>, first: string, label: (p: string) => string): Promise<ConfigLayer[]> {
  const layers: ConfigLayer[] = [];
  const seen = new Set<string>();
  let next: string | undefined = first;
  while (next) {
    if (seen.has(next)) throw new ConfigError(`circular "extends" chain at ${next}`);
    if (seen.size >= 5) throw new ConfigError('"extends" chain is deeper than 5 files');
    seen.add(next);
    const text = await read(next);
    if (text === undefined) throw new ConfigError(`cannot read ${label(next)}`);
    const raw = parseConfigText(text, label(next));
    layers.unshift({ source: label(next), raw });
    const ext = raw.extends;
    next = typeof ext === 'string' ? path.posix.normalize(path.posix.join(path.posix.dirname(next), ext)) : undefined;
    if (next?.startsWith('..')) throw new ConfigError(`"extends" may not point outside the repository (${ext})`);
  }
  return layers;
}

export async function loadConfig(root: string, source: ConfigSource, orgConfigPath?: string): Promise<LoadedConfig> {
  const notes: string[] = [];
  let orgLayer: ConfigLayer | undefined;
  if (orgConfigPath) {
    let text: string;
    try {
      text = await fs.readFile(orgConfigPath, 'utf8');
    } catch {
      throw new ConfigError(`cannot read organization configuration ${orgConfigPath}`);
    }
    orgLayer = { source: orgConfigPath, raw: parseConfigText(text, orgConfigPath) };
  }

  let repoLayers: ConfigLayer[] = [];
  if (source.kind === 'file') {
    const dir = path.dirname(path.resolve(source.path));
    const read = async (p: string) => {
      try {
        return await fs.readFile(path.resolve(dir, p), 'utf8');
      } catch {
        return undefined;
      }
    };
    repoLayers = await loadChain(read, path.basename(source.path), (p) => path.join(path.dirname(source.path), p));
  } else {
    const read = reader(root, source);
    const where = source.kind === 'commit' ? `@${source.sha.slice(0, 12)}` : ' (working tree)';
    let found: string | undefined;
    for (const f of CONFIG_FILES) {
      if ((await read(f)) !== undefined) {
        found = f;
        break;
      }
    }
    if (found) repoLayers = await loadChain(read, found, (p) => `${p}${where}`);
    else notes.push(`No ${CONFIG_FILES[0]} found${where}; using built-in defaults.`);
  }
  const { config, notes: lockNotes } = resolveConfig(orgLayer, repoLayers);
  notes.push(...lockNotes);
  return { config, sources: [...(orgLayer ? [orgLayer.source] : []), ...repoLayers.map((l) => l.source)], notes };
}
