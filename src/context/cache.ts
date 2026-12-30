import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { RepoGuardConfig } from '../core/config.js';
import { INDEX_SCHEMA_VERSION, VERSION } from '../version.js';
import type { RepoIndex } from './types.js';

const KEEP = 5;

/** Cache key: base SHA, analyzer version, index schema and the configuration that shapes the index. */
export function indexCacheKey(sha: string, config: RepoGuardConfig): string {
  const relevant = {
    analysis: {
      include: config.analysis.include,
      ignore: config.analysis.ignore,
      maxFileSizeKb: config.analysis.maxFileSizeKb,
      maxFiles: config.analysis.maxFiles,
    },
    aliases: config.architecture.aliases,
    rootDepth: config.structure.rootDepth,
    tokens: config.tokens.files,
  };
  const h = createHash('sha256')
    .update(JSON.stringify([VERSION, INDEX_SCHEMA_VERSION, relevant]))
    .digest('hex')
    .slice(0, 16);
  return `index-${sha}-${h}.json`;
}

export async function readCachedIndex(dir: string, key: string): Promise<RepoIndex | undefined> {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(dir, key), 'utf8')) as RepoIndex;
    if (raw.schemaVersion !== INDEX_SCHEMA_VERSION || raw.toolVersion !== VERSION) return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

export async function writeCachedIndex(dir: string, key: string, index: RepoIndex): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `${key}.${process.pid}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(index));
  await fs.rename(tmp, path.join(dir, key));
  // Keep only the most recent indexes.
  const entries = await fs.readdir(dir);
  const stats = await Promise.all(
    entries.filter((e) => e.startsWith('index-') && e.endsWith('.json')).map(async (e) => ({ e, t: (await fs.stat(path.join(dir, e))).mtimeMs })),
  );
  for (const { e } of stats.sort((a, b) => b.t - a.t).slice(KEEP)) await fs.rm(path.join(dir, e), { force: true });
}
