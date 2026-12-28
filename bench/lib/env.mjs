import { readFileSync } from 'node:fs';
import path from 'node:path';

const NAME = 'OPENROUTER_API_KEY';

/** Minimal KEY=VALUE parser: comments, `export`, and single or double quotes. */
export function parseEnv(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const quoted = /^(["'])(.*?)\1/.exec(match[2]);
    values[match[1]] = quoted ? quoted[2] : match[2].replace(/(^|\s)#.*$/, '').trim();
  }
  return values;
}

const usable = (value) => {
  const key = (value ?? '').trim();
  return key && !key.includes('your-key-here') ? key : null;
};

/**
 * @param {{env?:Record<string,string|undefined>, cwd:string}} opts cwd is the repo root, where .env.local lives
 * @returns {string|null}
 */
export function getApiKey({ env = process.env, cwd }) {
  const fromEnv = usable(env[NAME]);
  if (fromEnv) return fromEnv;
  try {
    return usable(parseEnv(readFileSync(path.join(cwd, '.env.local'), 'utf8'))[NAME]);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
