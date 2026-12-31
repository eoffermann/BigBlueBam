import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The mcp-server container is published on the host only for MCP clients on
// the same machine. Other machines reach MCP through nginx at
// http://<host>/mcp/, so every host port mapping of the mcp-server service
// in docker-compose.yml binds to the loopback address.
describe('mcp-server docker-compose port binding', () => {
  const repoRoot = join(__dirname, '..', '..', '..');
  const lines = readFileSync(join(repoRoot, 'docker-compose.yml'), 'utf8').split(/\r?\n/);

  function mcpServerPorts(): string[] {
    const start = lines.findIndex((l) => /^\s{2}mcp-server:\s*$/.test(l));
    if (start === -1) throw new Error('mcp-server service not found in docker-compose.yml');
    let end = lines.findIndex((l, i) => i > start && /^\s{2}\S/.test(l));
    if (end === -1) end = lines.length;
    const portsAt = lines.findIndex((l, i) => i > start && i < end && /^\s{4}ports:\s*$/.test(l));
    if (portsAt === -1) return [];
    const out: string[] = [];
    for (let i = portsAt + 1; i < end; i++) {
      const line = lines[i]!;
      if (/^\s*#/.test(line) || line.trim() === '') continue;
      const m = line.match(/^\s{6}-\s*['"]?([^'"]+?)['"]?\s*$/);
      if (!m) break;
      out.push(m[1]!);
    }
    return out;
  }

  it('publishes the MCP port', () => {
    expect(mcpServerPorts().length).toBeGreaterThan(0);
  });

  it('binds every published port to 127.0.0.1', () => {
    for (const mapping of mcpServerPorts()) {
      expect(mapping.startsWith('127.0.0.1:'), mapping).toBe(true);
    }
  });
});
