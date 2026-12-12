/** Normalizes slash-separated resource paths without Node's path module (browser/Android safe). */
export function normalizeResourcePath(p: string): string {
  const parts: string[] = [];
  for (const part of p.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { if (!parts.length) return '..'; parts.pop(); } else parts.push(part);
  }
  return parts.join('/');
}
