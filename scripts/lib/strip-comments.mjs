/**
 * The one comment stripper for the scripts that scan TypeScript source as text
 * (#459). It removes // and /* *\/ comments while respecting string and template
 * literals, so an apostrophe in a comment cannot make a scanner think a string has
 * started. Newlines inside removed block comments are kept, so line numbers in the
 * stripped text match the original file.
 */
export function stripComments(source) {
  let out = '';
  let inString = null;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (inString) {
      out += c;
      if (c === '\\') {
        out += source[i + 1] ?? '';
        i++;
        continue;
      }
      if (c === inString) inString = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      inString = c;
      out += c;
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end < 0 ? source.length : end + 2;
      const removed = source.slice(i, stop);
      out += removed.replace(/[^\n]/g, '');
      i = stop - 1;
      continue;
    }
    out += c;
  }
  return out;
}
