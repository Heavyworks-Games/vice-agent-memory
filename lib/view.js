'use strict';
// What an agent sees of the memory: one node and the titles below it, within a token budget. Never the tree.

const tokens = (s) => Math.ceil(String(s).length / 4);
const firstSentence = (s, max = 110) => {
  const m = String(s).match(/^.*?[.!?](\s|$)/);
  const t = (m ? m[0] : String(s)).trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const ago = (ms) => {
  const d = (Date.now() - ms) / 86400000;
  if (d < 1) return 'today';
  if (d < 2) return 'yesterday';
  if (d < 60) return `${Math.floor(d)} days ago`;
  return new Date(ms).toISOString().slice(0, 10);
};

function freshLabel(f) {
  if (f.state === 'fresh') return 'code unchanged since written';
  if (f.state === 'unchecked') return 'not checked against the code';
  const parts = [];
  if (f.changed.length) parts.push(`changed: ${f.changed.map((s) => s.display).join(', ')}`);
  if (f.missing.length) parts.push(`gone: ${f.missing.map((s) => s.display).join(', ')}`);
  if (f.gone && f.gone.length) parts.push(`the note names code that is gone: ${f.gone.join(', ')}`);
  return `STALE (${parts.join('; ')}); verify, then write reviewed: true`;
}

/**
 * @param store MemoryStore
 * @param node the node, or null for the top
 * @param opts { budget, full, freshOf: (node) => freshness, staleCount: (node) => number }
 */
function open(store, node, opts) {
  const budget = Math.max(150, Math.min(4000, opts.budget || 400));
  const out = [];
  const kids = store.children(node ? node.id : null);
  if (!node) {
    out.push(`Memory of ${opts.rootName}: ${store.nodes.size} nodes. Top level:`);
    if (!kids.length) return `${out[0].replace(/ Top level:$/, '')}\nEmpty. Start with the main systems: write node "<System>" with a summary, then children like "<System> / <Part>".`;
  } else {
    out.push(`${store.pathOf(node)}  (id ${node.id}, updated ${ago(node.updatedAt)}${node.by ? ` by ${node.by}` : ''})`);
    out.push(node.summary);
    const f = opts.freshOf(node);
    if (!(node.symbols && node.symbols.length) && f.gone && f.gone.length) out.push(freshLabel(f));
    if (node.symbols && node.symbols.length) {
      out.push(`code (${freshLabel(f)}):`);
      for (const s of node.symbols) out.push(`  ${s.kind || 'symbol'} ${s.display}  ${s.file || ''}  id ${s.id}`);
    }
    if (node.links && node.links.length) out.push(`see also: ${node.links.map((l) => { const t = store.get(l.to); return t ? `${store.pathOf(t)}${l.label ? ` (${l.label})` : ''}` : null; }).filter(Boolean).join('; ')}`);
    if (node.note) {
      const used = tokens(out.join('\n'));
      const room = (budget - used - kids.length * 25) * 4;
      if (opts.full || node.note.length <= room) out.push(`note:\n${node.note}`);
      else {
        const cut = Math.max(200, room);
        const shown = node.note.slice(0, cut);
        const restLines = node.note.slice(cut).split('\n').length;
        out.push(`note:\n${shown}…\n(note continues, ${restLines} more lines: open with full: true)`);
      }
    }
    if (kids.length) out.push(`${kids.length} part${kids.length === 1 ? '' : 's'}:`);
  }
  let shownKids = 0;
  for (const c of kids) {
    const grand = store.children(c.id).length;
    const stale = opts.staleCount(c);
    const line = `  ${c.title} — ${firstSentence(c.summary)}${grand ? ` [${grand} part${grand === 1 ? '' : 's'}]` : ''}${c.note ? ` [note ${tokens(c.note)} tok]` : ''}${stale ? ` [${stale} stale]` : ''}`;
    if (tokens(out.join('\n')) + tokens(line) > budget && shownKids > 0) break;
    out.push(line);
    shownKids++;
  }
  if (shownKids < kids.length) out.push(`  (+${kids.length - shownKids} more: raise budget)`);
  if (kids.length) out.push(`Go down with open node: "${node ? `${store.pathOf(node)} / ` : ''}<title>".`);
  return out.join('\n');
}

function found(store, r, query) {
  if (!r.total) return `Nothing in the memory matches "${query}".`;
  const lines = r.nodes.map((n) => `  ${store.pathOf(n)} — ${firstSentence(n.summary)}  (id ${n.id})`);
  return `${r.total} node${r.total === 1 ? '' : 's'} match "${query}":\n${lines.join('\n')}${r.total > r.nodes.length ? `\n(+${r.total - r.nodes.length} more: add words)` : ''}`;
}

module.exports = { open, found, firstSentence, freshLabel, tokens, ago };
