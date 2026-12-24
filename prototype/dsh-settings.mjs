import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { parse } from 'yaml';
import { aiEndpoint } from './ai-client.mjs';

export async function readDshProvider() {
  try {
    const locator = join(process.env.APPDATA, 'DSH NEXT', 'home', 'desktop-next-last-home.json');
    const { home } = JSON.parse(await readFile(locator, 'utf8'));
    if (typeof home !== 'string' || !isAbsolute(home)) return null;
    const patches = parse(await readFile(join(home, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8'));
    const configs = Array.isArray(patches) ? patches.filter(patch => patch?.config).map(patch => patch.config) : [];
    const active = configs.findLast(config => typeof config.provider === 'string' && typeof config.model === 'string');
    if (!active) return null;
    const providers = Object.assign(Object.create(null), ...configs.map(config => config.providers || {}));
    const entry = providers[active.provider];
    if (entry?.api !== 'openai-completions' || typeof entry.baseURL !== 'string') return null;
    aiEndpoint(entry.baseURL);
    return { provider: 'compatible', base: entry.baseURL, model: active.model };
  } catch {
    return null;
  }
}
