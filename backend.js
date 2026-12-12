'use strict';
// Agent Memory Graph for Vice: what the code base means, kept as a tree of small nodes tied to the code.
// Agents walk it top-down (one node per answer, within a budget); a node whose code changed since it
// was written is marked stale. The structure of the code itself comes from Roslyn C#, not from here.

const vice = require('vice');
const { app, ipcMain, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MemoryStore, freshness, extractMentions } = require('./lib/store');
const view = require('./lib/view');

const send = (ch, payload) => {
  try {
    vice.ui.send(ch, payload);
  } catch {
    /* no tab open */
  }
};
const avail = (id) => {
  try {
    return !!(vice.modules && vice.modules.isAvailable(id));
  } catch {
    return false;
  }
};

// ------------------------------------------------------------------ stores (one per code base)

const stores = new Map();
const keyOf = (root) => path.resolve(root).toLowerCase();

/** The memory of a code base is a file in it, next to the code it describes: <root>/vice-memory/memory.json. */
const fileOf = (root) => path.join(root, 'vice-memory', 'memory.json');

/**
 * This module was called "Code Memory" (id code-memory) and kept the memory in its module data. A memory found
 * there (or in this module's data) moves into the project once.
 */
const OLD_DIRS = () => [path.join(path.dirname(vice.dataDir), 'code-memory', 'memory'), path.join(vice.dataDir, 'memory')];
const oldFileOf = (root) => {
  const name = `${crypto.createHash('sha1').update(keyOf(root)).digest('hex').slice(0, 16)}.json`;
  return OLD_DIRS().map((d) => path.join(d, name)).find((p) => fs.existsSync(p)) || '';
};

function migrate(root, file) {
  const old = oldFileOf(root);
  try {
    if (!old) return;
    if (fs.existsSync(file) || !fs.existsSync(old)) return;
    const data = JSON.parse(fs.readFileSync(old, 'utf8'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ version: 1, nodes: data.nodes || [] }, null, 1)}\n`);
    fs.renameSync(old, `${old}.moved`);
    vice.log(`moved the memory of ${root} into ${file}`);
  } catch (err) {
    vice.log('moving the memory into the project failed:', err.message);
  }
}

function storeFor(root) {
  const k = keyOf(root);
  let s = stores.get(k);
  if (s) {
    if (s.reloadIfChanged()) send('changed', { root, why: 'file' });
  } else {
    const file = fileOf(root);
    migrate(root, file);
    s = new MemoryStore({ file, root, onChange: (node, why) => send('changed', { root, id: node && node.id, why }) });
    stores.set(k, s);
    const roots = vice.storage.get('roots', []).filter((r) => keyOf(r) !== k);
    roots.unshift(root);
    vice.storage.set('roots', roots.slice(0, 20));
    send('roots', { root });
  }
  return s;
}

const flushAll = () => {
  for (const s of stores.values()) {
    try {
      s.flush();
    } catch (err) {
      vice.log('saving memory failed:', err.message);
    }
  }
};
if (app && typeof app.on === 'function') app.on('before-quit', flushAll);
process.on('exit', flushAll);

// ------------------------------------------------------------------ the code base of a session

function gitRoot(dir) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return null;
  }
}

async function withCwd(meta = {}) {
  if (meta.cwd || !meta.sessionId || !vice.sessions || typeof vice.sessions.get !== 'function') return meta;
  try {
    const s = await vice.sessions.get(meta.sessionId);
    return s && s.cwd ? { ...meta, cwd: s.cwd } : meta;
  } catch {
    return meta;
  }
}

async function rootOf(args, meta) {
  const start = args.root || (await withCwd(meta)).cwd;
  if (!start) throw new Error('The project folder of this session is not known: pass root.');
  if (avail('roslyn')) {
    try {
      const r = await vice.modules.call('roslyn', 'rootFor', [start], { timeoutMs: 10_000 });
      if (r) return r;
    } catch {
      /* fall back */
    }
  }
  return gitRoot(start) || path.resolve(start);
}

// ------------------------------------------------------------------ the code (through Roslyn C#, optional)

/** Current hashes of these symbol ids, or null when they cannot be checked (no Roslyn C#, or not loaded and start=false). */
async function currentHashes(root, ids, { start = false } = {}) {
  if (!ids.length) return {};
  if (!avail('roslyn')) return null;
  try {
    if (!start) {
      const st = await vice.modules.call('roslyn', 'status', [root], { timeoutMs: 5_000 });
      if (!st || st.state !== 'ready') return null;
    }
    return await vice.modules.call('roslyn', 'hashes', [root, ids], { timeoutMs: 5 * 60_000 });
  } catch (err) {
    vice.log('hash check skipped:', err.message);
    return null;
  }
}

/** Names / ids to anchored symbols { id, display, kind, file, hash }. Ambiguous or unknown names are errors. */
async function resolveSymbols(root, refs) {
  if (!refs.length) return [];
  if (!avail('roslyn')) throw new Error('Linking code needs the Roslyn C# module (install it, or leave symbols out).');
  const list = await vice.modules.call('roslyn', 'resolve', [root, refs], { timeoutMs: 5 * 60_000 });
  const bad = list.filter((r) => r.error);
  if (bad.length) {
    throw new Error(
      bad
        .map((b) => `${b.query}: ${b.error}${b.candidates ? `\n${b.candidates.map((c) => `  ${c.display}  ${c.file}:${c.line}  id ${c.id}`).join('\n')}` : ''}`)
        .join('\n') + '\nNothing was written. Pass ids for these.',
    );
  }
  const out = [];
  for (const r of list) for (const x of r.symbols || [r]) if (!out.some((o) => o.id === x.id)) out.push({ id: x.id, display: x.display, kind: x.kind, file: x.file, hash: x.hash });
  return out;
}

/**
 * Which names in a text are code. Only when Roslyn C# is loaded (start: false) or may be started. null = not checked.
 * found: [{ name, ids, display }]; broken: ["Type.Member" whose type exists but member does not].
 */
async function mentionsIn(root, text, { start = false } = {}) {
  const names = extractMentions(text);
  if (!names.length) return { found: [], broken: [] };
  if (!avail('roslyn')) return null;
  try {
    if (!start) {
      const st = await vice.modules.call('roslyn', 'status', [root], { timeoutMs: 5_000 });
      if (!st || st.state !== 'ready') return null;
    }
    const list = await vice.modules.call('roslyn', 'mentions', [root, names], { timeoutMs: 5 * 60_000 });
    return {
      found: list.filter((m) => m.ids && m.ids.length).map((m) => ({ name: m.name, ids: m.ids, display: m.display })),
      broken: list.filter((m) => !(m.ids && m.ids.length) && m.typeExists).map((m) => m.name),
    };
  } catch (err) {
    vice.log('mention check skipped:', err.message);
    return null;
  }
}

async function freshnessMap(root, store, nodes, opts) {
  const ids = store.allSymbolIds(nodes);
  const current = await currentHashes(root, ids, opts);
  const map = new Map(nodes.map((n) => [n.id, freshness(n, current)]));
  return { map, checked: current !== null };
}

// ------------------------------------------------------------------ agent tools

const arr = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : String(v).split(',').map((s) => s.trim()).filter(Boolean));
const ROOT = { type: 'string', description: "The code base folder. Default: the session's project." };
const NODE = { type: 'string', description: 'A node path ("Mesh Generation / Unity mesh") or id. Empty = the top.' };

// One line every agent session gets (Agent Tools adds it to the session instructions).
const HINT =
  'Code base memory: before working on code, agent-memory_find what earlier sessions learned about it; when you learn something the code does not say (why it is so, pitfalls, decisions), save it with agent-memory_write.';

const TOOLS = [
  {
    name: 'open',
    description:
      "Long-term memory of this code base (what systems do and why), as a tree. Returns ONE node: its summary, note, the code it is about (marked STALE if that code changed since), and the titles of its parts. Start at the top and go down only the branch you need; never the whole tree. Read it before working on a system you don't know.",
    inputSchema: {
      type: 'object',
      properties: { node: NODE, full: { type: 'boolean', description: 'Show the whole note.' }, budget: { type: 'number', description: 'Max tokens for the answer (default 400).' }, root: ROOT },
    },
  },
  {
    name: 'find',
    description: 'Search the memory (titles, summaries, notes, linked symbol names). Returns node paths to open.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' }, root: ROOT }, required: ['query'] },
  },
  {
    name: 'write',
    description:
      'Add or change a node of the memory: what a system / part is for, why it is built so, pitfalls. Keep nodes small (summary ≤ 280 chars, note ≤ 4000): split big topics into parts ("A / B"). symbols: the code it is about (names or ids, resolved by the compiler), so the node is flagged when that code changes. reviewed: true after checking a stale node. remove: true deletes it with its parts.',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string', description: 'Path ("System / Part") or id. A new path creates the last part (its parent must exist).' },
        title: { type: 'string', description: 'Rename.' },
        summary: { type: 'string', description: 'One or two sentences: what it is and why. Required for a new node.' },
        note: { type: 'string', description: 'Details (replaces the note).' },
        append: { type: 'string', description: 'Add to the end of the note.' },
        symbols: { type: 'array', items: { type: 'string' }, description: 'Replace the linked code (names or ids).' },
        addSymbols: { type: 'array', items: { type: 'string' } },
        removeSymbols: { type: 'array', items: { type: 'string' } },
        links: { type: 'array', items: { type: 'string' }, description: 'Related nodes (paths or ids), replaces the list.' },
        moveTo: { type: 'string', description: 'New parent path or id ("" = top).' },
        reviewed: { type: 'boolean', description: 'The node was checked against the code: take the current code as the new baseline.' },
        remove: { type: 'boolean' },
        root: ROOT,
      },
      required: ['node'],
    },
  },
  {
    name: 'stale',
    description: 'Memory nodes whose linked code changed or disappeared since they were written, or whose text names code that is gone (checks with the compiler; loads Roslyn C# if needed). Verify each, then write it with reviewed: true (or fix it).',
    inputSchema: { type: 'object', properties: { node: { ...NODE, description: 'Only below this node.' }, root: ROOT } },
  },
].map((t) => ({ timeoutMs: 5 * 60_000, ...t }));

function nodeOrThrow(store, ref) {
  const n = store.find(ref);
  if (n) return n;
  const hits = store.search(String(ref).split('/').pop() || '', 5);
  throw new Error(`No node "${ref}".${hits.total ? ` Did you mean:\n${hits.nodes.map((h) => `  ${store.pathOf(h)}`).join('\n')}` : ' Open the top (no node) to see what exists.'}`);
}

const tools = {
  async open(args, meta) {
    const root = await rootOf(args, meta);
    const store = storeFor(root);
    const node = args.node ? nodeOrThrow(store, args.node) : null;
    const shown = [node, ...store.children(node ? node.id : null)].filter(Boolean);
    const { map } = await freshnessMap(root, store, shown.concat(shown.flatMap((n) => store.descendants(n.id))).slice(0, 400));
    const staleCount = (n) => [n, ...store.descendants(n.id)].filter((x) => map.has(x.id) && map.get(x.id).state === 'stale').length;
    return view.open(store, node, {
      budget: args.budget,
      full: !!args.full,
      rootName: path.basename(root),
      freshOf: (n) => map.get(n.id) || freshness(n, null),
      staleCount,
    });
  },
  async find(args, meta) {
    const root = await rootOf(args, meta);
    const store = storeFor(root);
    return view.found(store, store.search(args.query || '', Math.max(1, Math.min(50, args.limit || 15))), args.query);
  },
  async write(args, meta) {
    const root = await rootOf(args, meta);
    const store = storeFor(root);
    const m = await withCwd(meta);
    const by = m.agent || 'agent';
    const ref = String(args.node || '').trim();
    if (!ref) throw new Error('Give node: a path like "System / Part", or an id.');
    let node = store.find(ref);
    if (!node && /^[0-9a-f]{10}$/.test(ref)) throw new Error(`No node with id ${ref}.`);
    if (args.remove) {
      if (!node) throw new Error(`No node "${ref}".`);
      const n = store.remove(node.id);
      return `Removed "${store.pathOf(node) || node.title}"${n > 1 ? ` and its ${n - 1} parts` : ''}.`;
    }
    // resolve everything first: an error writes nothing
    const patch = {};
    for (const k of ['title', 'summary', 'note', 'append']) if (args[k] !== undefined) patch[k] = args[k];
    if (args.symbols !== undefined) patch.symbols = await resolveSymbols(root, arr(args.symbols));
    if (args.addSymbols !== undefined || args.removeSymbols !== undefined) {
      const base = patch.symbols || (node ? node.symbols : []);
      const add = await resolveSymbols(root, arr(args.addSymbols));
      const drop = new Set(arr(args.removeSymbols));
      const keep = base.filter((s) => !drop.has(s.id) && !drop.has(s.display) && !drop.has(s.display.split('(')[0]));
      patch.symbols = [...keep, ...add.filter((a) => !keep.some((k) => k.id === a.id))];
    }
    if (args.links !== undefined) {
      patch.links = arr(args.links).map((l) => {
        const t = store.find(l);
        if (!t) throw new Error(`Link target "${l}" does not exist.`);
        return { to: t.id };
      });
    }
    if (args.moveTo !== undefined) {
      const p = String(args.moveTo).trim();
      patch.parent = p ? nodeOrThrow(store, p).id : null;
    }
    // code the summary / note names without linking it: tracked, so the node goes stale when that code disappears
    let mentionNote = '';
    const textChanged = patch.summary !== undefined || patch.note !== undefined || patch.append !== undefined;
    if (textChanged || patch.symbols !== undefined || args.reviewed) {
      const note = patch.note !== undefined ? String(patch.note || '') : (node && node.note) || '';
      const text = `${patch.summary ?? (node ? node.summary : '')}\n${note}\n${patch.append || ''}`;
      const m = await mentionsIn(root, text, { start: patch.symbols !== undefined || !!args.reviewed });
      if (m) {
        const linked = new Set((patch.symbols || (node ? node.symbols : []) || []).map((s) => s.id));
        const unlinked = m.found.filter((x) => !x.ids.some((id) => linked.has(id)));
        patch.mentions = unlinked.map((x) => ({ name: x.name, ids: x.ids }));
        if (unlinked.length) mentionNote += `\nThe text names ${unlinked.length} piece${unlinked.length === 1 ? '' : 's'} of code it does not link (tracked now: the node goes stale if they disappear; link with addSymbols to also see changes): ${unlinked.slice(0, 12).map((x) => x.name).join(', ')}${unlinked.length > 12 ? ', …' : ''}`;
        if (m.broken.length) mentionNote += `\nNot in the code (the type exists, the member does not: renamed, removed or a typo?): ${m.broken.join(', ')}`;
      } else if (node && node.mentions && textChanged) {
        // cannot check now: keep only the tracked names the new text still contains
        patch.mentions = node.mentions.filter((x) => text.includes(x.name));
      }
    }
    if (args.reviewed) {
      if (!node) throw new Error(`No node "${ref}" to mark reviewed.`);
      const ids = (patch.symbols || node.symbols || []).map((s) => s.id);
      const current = await currentHashes(root, ids, { start: true });
      if (current === null) throw new Error('Cannot check the code now (Roslyn C# is not available).');
      const gone = ids.filter((id) => !current[id]);
      if (gone.length) throw new Error(`Linked code no longer exists: ${gone.join(', ')}. Replace it (symbols / removeSymbols), then mark reviewed.`);
      patch.symbols = (patch.symbols || node.symbols).map((s) => ({ ...s, hash: current[s.id].hash, display: current[s.id].display, file: current[s.id].file }));
      patch.reviewed = true;
    }
    if (!node) {
      node = store.ensurePath(ref, { summary: patch.summary, note: patch.note || patch.append || '', symbols: patch.symbols || [], links: patch.links || [], by });
      if (patch.mentions) store.update(node.id, { mentions: patch.mentions }, by);
      return `Created "${store.pathOf(node)}" (id ${node.id})${node.symbols.length ? `, linked to ${node.symbols.length} symbol${node.symbols.length === 1 ? '' : 's'}` : ''}.${mentionNote}`;
    }
    store.update(node.id, patch, by);
    return `Updated "${store.pathOf(node)}" (id ${node.id}).${mentionNote}`;
  },
  async stale(args, meta) {
    const root = await rootOf(args, meta);
    const store = storeFor(root);
    const top = args.node ? nodeOrThrow(store, args.node) : null;
    const all = top ? [top, ...store.descendants(top.id)] : [...store.nodes.values()];
    const nodes = all.filter((n) => (n.symbols && n.symbols.length) || (n.mentions && n.mentions.length));
    // names in the text, checked now: also for nodes written before names were tracked
    const named = await mentionsIn(root, all.map((n) => `${n.summary}\n${n.note || ''}`).join('\n'), { start: true });
    const broken = new Map();
    if (named) {
      for (const n of all) {
        const mine = new Set(extractMentions(`${n.summary}\n${n.note || ''}`));
        const b = named.broken.filter((x) => mine.has(x));
        if (b.length) broken.set(n.id, b);
      }
    }
    if (!nodes.length && !broken.size) return 'No node here is linked to code or names code.';
    const { map, checked } = await freshnessMap(root, store, nodes, { start: true });
    if (!checked) return 'Cannot check: the Roslyn C# module is not installed or could not load this code base.';
    const stale = nodes.filter((n) => map.get(n.id).state === 'stale');
    const lines = stale.map((n) => {
      const f = map.get(n.id);
      const b = (broken.get(n.id) || []).filter((x) => !(f.gone || []).includes(x));
      return `  ${store.pathOf(n)}: ${view.freshLabel(f).replace(/; verify.*$/, '')}${b.length ? `; names ${b.join(', ')}, not in the code` : ''}`;
    });
    for (const [id, b] of broken) if (!stale.some((n) => n.id === id)) lines.push(`  ${store.pathOf(store.get(id))}: names ${b.join(', ')}, not in the code (renamed, removed or a typo?)`);
    if (!lines.length) return `All ${nodes.length} linked nodes match the code.`;
    return `${lines.length} of ${Math.max(nodes.length, lines.length)} linked nodes are stale:\n${lines.join('\n')}\nCheck each against the code, fix the text if needed, then write it with reviewed: true.`;
  },
};

for (const t of TOOLS) {
  vice.exports.handle(`tool:${t.name}`, async (_ctx, args = {}, meta = {}) => tools[t.name](args || {}, meta || {}));
}

// For Roslyn C# (fence from a node): the code a node and its parts are linked to.
vice.exports.handle('nodeSymbols', (_ctx, root, ref) => {
  const store = storeFor(String(root));
  const n = store.find(String(ref || ''));
  if (!n) return null;
  const ids = new Set();
  for (const x of [n, ...store.descendants(n.id)]) for (const s of x.symbols || []) ids.add(s.id);
  return { id: n.id, path: store.pathOf(n), symbols: [...ids] };
});

async function registerTools() {
  try {
    if (!avail('agent-tools')) return;
    await vice.modules.call('agent-tools', 'registerTools', [TOOLS, { hint: HINT }]);
  } catch (err) {
    vice.log('agent-tools registration skipped:', err && (err.code || err.message));
  }
}
if (typeof vice.on === 'function') {
  vice.on('modules-change', () => {
    registerTools();
    send('features', features());
  });
}
const features = () => ({ agentTools: avail('agent-tools'), roslyn: avail('roslyn') });

async function knownRoots() {
  const out = [];
  if (avail('roslyn')) {
    try {
      out.push(...((await vice.modules.call('roslyn', 'recentRoots', [], { timeoutMs: 5_000 })) || []));
    } catch {
      /* older Roslyn C# */
    }
  }
  // memories not moved into their project yet know their code base
  for (const dir of OLD_DIRS()) {
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch {
      continue;
    }
    for (const n of names) {
      try {
        const r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')).root;
        if (r) out.push(r);
      } catch {
        /* unreadable: skip */
      }
    }
  }
  return [...new Map(out.filter((r) => typeof r === 'string' && fs.existsSync(r)).map((r) => [keyOf(r), r])).values()];
}

// ------------------------------------------------------------------ the tab

const plain = (n, store) => ({ ...n, path: store.pathOf(n), childCount: store.children(n.id).length });

const api = {
  async state() {
    let roots = vice.storage.get('roots', []);
    if (!roots.length) {
      // first open: offer the code bases Roslyn C# knows, and the old module-data memories
      for (const r of await knownRoots()) if (!roots.some((x) => keyOf(x) === keyOf(r))) roots.push(r);
      if (roots.length) vice.storage.set('roots', roots.slice(0, 20));
    }
    roots = roots.filter((r) => fs.existsSync(r));
    return { roots, features: features(), last: vice.storage.get('lastRoot', '') || roots[0] || '' };
  },
  addRoot(folder) {
    const root = gitRoot(folder) || path.resolve(folder);
    storeFor(root);
    return root;
  },
  setLast: (root) => (vice.storage.set('lastRoot', root), true),
  async pickFolder() {
    const r = await dialog.showOpenDialog({ title: 'Open the memory of a code base (its folder)', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return null;
    return api.addRoot(r.filePaths[0]);
  },
  children(root, id) {
    const store = storeFor(root);
    return store.children(id || null).map((n) => plain(n, store));
  },
  node(root, id) {
    const store = storeFor(root);
    const n = store.get(id);
    if (!n) return null;
    const mine = new Set((n.symbols || []).map((s) => s.id));
    const sameCode = mine.size
      ? [...store.nodes.values()]
          .filter((o) => o.id !== n.id && (o.symbols || []).some((s) => mine.has(s.id)))
          .map((o) => ({ id: o.id, path: store.pathOf(o), shared: o.symbols.filter((s) => mine.has(s.id)).map((s) => s.display) }))
      : [];
    const linkedFrom = [...store.nodes.values()].filter((o) => (o.links || []).some((l) => l.to === n.id)).map((o) => ({ id: o.id, path: store.pathOf(o) }));
    return {
      ...plain(n, store),
      links: (n.links || []).map((l) => ({ ...l, path: store.get(l.to) ? store.pathOf(store.get(l.to)) : '?' })),
      parts: store.children(n.id).map((c) => ({ id: c.id, title: c.title, summary: view.firstSentence(c.summary), childCount: store.children(c.id).length })),
      sameCode,
      linkedFrom,
    };
  },
  /** Everything, for the graph view of the tab (agents never get this). */
  graph(root) {
    const store = storeFor(root);
    return {
      file: store.file,
      nodes: [...store.nodes.values()].map((n) => ({
        id: n.id,
        parent: n.parent || null,
        title: n.title,
        path: store.pathOf(n),
        summary: view.firstSentence(n.summary, 160),
        symbols: (n.symbols || []).map((s) => ({ id: s.id })),
        links: n.links || [],
      })),
    };
  },
  async freshness(root, ids, start) {
    const store = storeFor(root);
    const nodes = ids.map((id) => store.get(id)).filter(Boolean);
    const { map, checked } = await freshnessMap(root, store, nodes, { start: !!start });
    return { checked, map: Object.fromEntries(map) };
  },
  search: (root, q) => {
    const store = storeFor(root);
    const r = store.search(q, 50);
    return { total: r.total, nodes: r.nodes.map((n) => plain(n, store)) };
  },
  async save(root, id, patch) {
    const store = storeFor(root);
    const p = { ...patch };
    if (p.symbolsText !== undefined) {
      p.symbols = await resolveSymbols(root, arr(p.symbolsText));
      delete p.symbolsText;
    }
    return plain(store.update(id, p, 'you'), store);
  },
  async create(root, parentId, title, summary) {
    const store = storeFor(root);
    return plain(store.create({ parent: parentId || null, title, summary, by: 'you' }), store);
  },
  remove: (root, id) => storeFor(root).remove(id),
  async review(root, id) {
    return tools.write({ root, node: id, reviewed: true }, { agent: 'you' });
  },
  async stale(root) {
    return tools.stale({ root }, {});
  },
};

ipcMain.handle('api', async (_event, method, ...args) => {
  const fn = api[method];
  if (typeof fn !== 'function') throw new Error(`Unknown method ${method}`);
  return fn(...args);
});

registerTools();

module.exports = { api, tools, TOOLS, storeFor }; // for tests
