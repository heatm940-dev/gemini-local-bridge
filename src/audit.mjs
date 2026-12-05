import fs from 'node:fs/promises';
import path from 'node:path';

export function createAuditLogger(stateDir, maxInMemory = 100) {
  const entries = [];
  const file = path.join(stateDir, 'audit.jsonl');
  let writeChain = Promise.resolve();

  function summarizeArgs(args) {
    if (!args || typeof args !== 'object') return '';
    const parts = [];
    for (const key of ['engine', 'mode']) {
      if (args[key] !== undefined && args[key] !== null) {
        const val = String(args[key]).replace(/\s+/g, ' ').slice(0, 90);
        parts.push(`${key}=${val}`);
      }
    }
    return parts.join(' ').slice(0, 180);
  }

  function record({ tool, args, outcome, ok, reason = '', durationMs = 0 }) {
    const entry = {
      at: new Date().toISOString(),
      tool,
      summary: summarizeArgs(args),
      outcome,
      ok: Boolean(ok),
      reason: String(reason || '').slice(0, 200),
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    };
    entries.push(entry);
    if (entries.length > maxInMemory) entries.shift();
    writeChain = writeChain
      .then(async () => {
        await fs.mkdir(stateDir, { recursive: true });
        await fs.appendFile(file, JSON.stringify(entry) + '\n', 'utf8');
      })
      .catch(() => {});
    return entry;
  }

  function recent(limit = 50) {
    const n = Math.max(1, Math.min(maxInMemory, Number(limit) || 50));
    return entries.slice(-n).reverse();
  }

  async function flush() {
    await writeChain;
  }

  return { record, recent, flush };
}
