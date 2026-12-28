import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { UsageError } from './args.mjs';

export const DEFAULT_PROMPT = 'prompts/bill-split-v1.txt';

/** Path to store in a job: relative inside the repo, so a shared job doesn't show the home folder. */
export function portablePath(file, root) {
  const relative = path.relative(root, file);
  const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  return outside ? path.resolve(file) : relative.split(path.sep).join('/') || '.';
}

/**
 * @param {{file?:string|null, root:string, cwd?:string}} opts
 * @returns {Promise<{path:string, text:string, hash:string}>}
 */
export async function loadPrompt({ file, root, cwd = process.cwd() }) {
  const full = file ? path.resolve(cwd, file) : path.join(root, DEFAULT_PROMPT);
  let text;
  try {
    text = (await readFile(full, 'utf8')).replace(/^\uFEFF/, '');
  } catch (error) {
    throw new UsageError(`Can't read the prompt file ${full} (${error.code})`);
  }
  if (!text.trim()) throw new UsageError(`The prompt file ${full} is empty`);
  return { path: portablePath(full, root), text, hash: createHash('sha256').update(text).digest('hex') };
}
