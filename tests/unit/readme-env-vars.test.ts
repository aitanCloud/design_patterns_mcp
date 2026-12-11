/**
 * SPEC §10: the README's "Environment Variables" table is true. Every variable it lists as working
 * is read by the code (`src/` or `entrypoint.sh`); one the code does not act on is marked
 * "Not wired". Before this change the table listed five variables with no effect: two never read
 * (CACHE_MAX_SIZE, CACHE_TTL: this test catches that class) and three parsed into config that
 * nothing consumes (ENABLE_GRAPH_AUGMENTATION, EMBEDDING_COMPRESSION, ENABLE_MULTI_LEVEL_CACHE;
 * found by review, recorded in SPEC §11).
 */
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const projectRoot = path.resolve(import.meta.dirname, '..', '..');

function readTree(dir: string): string {
  return readdirSync(dir, { withFileTypes: true })
    .map(entry => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return readTree(full);
      return entry.name.endsWith('.ts') ? readFileSync(full, 'utf8') : '';
    })
    .join('\n');
}

function readmeEnvRows(): Array<{ name: string; wired: boolean }> {
  const readme = readFileSync(path.join(projectRoot, 'README.md'), 'utf8');
  // The first top-level "## Environment Variables" section; column padding is free (prettier
  // aligns markdown tables).
  const section = readme.split('\n## Environment Variables\n')[1]?.split('\n## ')[0] ?? '';
  return [...section.matchAll(/^\|\s*`([A-Z0-9_]+)`\s*\|.*$/gm)].map(match => ({
    name: match[1],
    wired: !match[0].includes('Not wired'),
  }));
}

describe('README environment variables (SPEC §10)', () => {
  const rows = readmeEnvRows();
  const code = `${readTree(path.join(projectRoot, 'src'))}\n${readFileSync(path.join(projectRoot, 'entrypoint.sh'), 'utf8')}`;

  it('parses the table', () => {
    expect(rows.length).toBeGreaterThan(5);
  });

  it.each(rows.filter(row => row.wired).map(row => row.name))('%s is read by the code', name => {
    const read = new RegExp(
      `process\\.env\\.${name}\\b|process\\.env\\[['"]${name}['"]\\]|\\$\\{?${name}\\b`
    );
    expect(code).toMatch(read);
  });
});
