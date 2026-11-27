import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

interface ModelRecord {
  id?: unknown;
  provider?: unknown;
}

export async function listOmpModels(binary: string): Promise<string[]> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(binary, ['models', '--json'], {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 15_000,
    }));
  } catch {
    throw new Error('Unable to read the OMP model catalog');
  }
  let parsed: { models?: ModelRecord[] };
  try {
    parsed = JSON.parse(stdout) as { models?: ModelRecord[] };
  } catch {
    throw new Error('OMP returned an invalid model catalog');
  }
  const models = (parsed.models ?? []).flatMap((model) => {
    if (typeof model.id !== 'string' || typeof model.provider !== 'string') return [];
    return [`${model.provider}/${model.id}`];
  });
  if (models.length === 0) throw new Error('OMP returned no available models');
  return models;
}

export async function resolveOmpModel(binary: string, requested: string): Promise<string> {
  return matchOmpModel(await listOmpModels(binary), requested);
}

export function matchOmpModel(models: readonly string[], requested: string): string {
  const query = requested.trim().toLowerCase();
  const exact = models.filter((model) => {
    const normalized = model.toLowerCase();
    const id = normalized.slice(normalized.indexOf('/') + 1);
    return normalized === query || id === query;
  });
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) throw new Error(`Model \`${requested}\` matches multiple providers; use provider/model`);

  const fuzzy = models.filter((model) => model.toLowerCase().includes(query));
  if (fuzzy.length === 1) return fuzzy[0]!;
  if (fuzzy.length > 1) {
    throw new Error(`Model \`${requested}\` matches multiple models; use a more specific provider/model`);
  }
  throw new Error(`Model \`${requested}\` was not found in the OMP model catalog`);
}
