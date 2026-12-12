'use strict';
// A tree of small notes about a code base. Each node: a title, a short summary, an optional bounded note,
// the code symbols it is about (with the hash of their declaration when written), and links to other nodes.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LIMITS = { title: 80, summary: 280, note: 4000, symbols: 24, links: 16, children: 200, mentions: 60 };

const newId = () => crypto.randomBytes(5).toString('hex');
const norm = (s) => String(s || '').trim().replace(/\s+/g, ' ');
const same = (a, b) => norm(a).toLowerCase() === norm(b).toLowerCase();

class MemoryStore {
  /** @param {{ file: string, root: string, onChange?: (node, why) => void }} opts */
  constructor({ file, root, onChange }) {
    this.file = file;
    this.root = root;
    this.onChange = onChange || (() => {});
    this.nodes = new Map();
    this.timer = null;
    this.load();
  }

  load() {
    this.nodes = new Map();
    this.mtime = 0;
    try {
      this.mtime = fs.statSync(this.file).mtimeMs;
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const n of data.nodes || []) this.nodes.set(n.id, n);
    } catch {
      /* new store */
    }
  }

  /** The file is in the project: a git pull or another Vice may change it. Re-read it then (one stat per call). */
  reloadIfChanged() {
    if (this.timer) return false; // our own change is about to be written
    let m = 0;
    try {
      m = fs.statSync(this.file).mtimeMs;
    } catch {
      /* deleted: keep what we have */
      return false;
    }
    if (m === this.mtime) return false;
    this.load();
    return true;
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    // no machine paths in the file: it is committed with the project. Sorted by path, so diffs stay small.
    const nodes = [...this.nodes.values()].sort((a, b) => this.pathOf(a).localeCompare(this.pathOf(b)));
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, nodes }, null, 1)}\n`);
    fs.renameSync(tmp, this.file);
    this.mtime = fs.statSync(this.file).mtimeMs;
  }

  saveSoon() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      try {
        this.flush();
      } catch {
        /* retried on the next change */
      }
    }, 400);
  }

  get(id) {
    return this.nodes.get(id) || null;
  }

  children(id) {
    return [...this.nodes.values()].filter((n) => (n.parent || null) === (id || null)).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.title.localeCompare(b.title));
  }

  descendants(id) {
    const out = [];
    const walk = (p) => {
      for (const c of this.children(p)) {
        out.push(c);
        walk(c.id);
      }
    };
    walk(id);
    return out;
  }

  pathOf(node) {
    const parts = [];
    for (let n = node, i = 0; n && i < 50; n = this.get(n.parent), i++) parts.unshift(n.title);
    return parts.join(' / ');
  }

  /** A node by id or by path "A / B / C" (titles, case-insensitive; "/" or " / " separated). */
  find(ref) {
    if (!ref) return null;
    const r = String(ref).trim();
    if (this.nodes.has(r)) return this.nodes.get(r);
    let parent = null;
    let node = null;
    for (const part of r.split('/').map(norm).filter(Boolean)) {
      node = this.children(parent).find((c) => same(c.title, part));
      if (!node) return null;
      parent = node.id;
    }
    return node;
  }

  /** Creates the missing nodes along a path; returns the last one. New nodes need a summary. */
  ensurePath(ref, leaf = {}) {
    const parts = String(ref).split('/').map(norm).filter(Boolean);
    if (!parts.length) throw new Error('Give a path, e.g. "Mesh Generation / Unity mesh".');
    let parent = null;
    let node = null;
    parts.forEach((title, i) => {
      node = this.children(parent).find((c) => same(c.title, title));
      if (!node) {
        const isLeaf = i === parts.length - 1;
        if (!isLeaf) throw new Error(`"${parts.slice(0, i + 1).join(' / ')}" does not exist yet: write it first (with a summary), then its children.`);
        node = this.create({ parent, title, ...leaf });
      }
      parent = node.id;
    });
    return node;
  }

  create({ parent = null, title, summary, note = '', symbols = [], links = [], by = '' }) {
    title = norm(title);
    summary = norm(summary);
    if (!title) throw new Error('A node needs a title.');
    if (title.includes('/')) throw new Error('A title cannot contain "/" (it separates path parts).');
    if (title.length > LIMITS.title) throw new Error(`Title too long (${title.length} > ${LIMITS.title}).`);
    if (!summary) throw new Error(`"${title}" is new: give it a summary (one or two sentences, what it is and why).`);
    if (parent && !this.get(parent)) throw new Error('The parent node does not exist.');
    if (this.children(parent).some((c) => same(c.title, title))) throw new Error(`"${title}" already exists there.`);
    if (this.children(parent).length >= LIMITS.children) throw new Error('Too many children: group them under a new node.');
    const now = Date.now();
    const node = { id: newId(), parent, title, summary: '', note: '', symbols: [], links: [], createdAt: now, updatedAt: now, reviewedAt: now, by };
    this.nodes.set(node.id, node);
    try {
      this.applyPatch(node, { summary, note, symbols, links });
    } catch (err) {
      this.nodes.delete(node.id);
      throw err;
    }
    this.onChange(node, 'create');
    this.saveSoon();
    return node;
  }

  applyPatch(node, p) {
    if (p.title !== undefined) {
      const t = norm(p.title);
      if (!t) throw new Error('A node needs a title.');
      if (t.includes('/')) throw new Error('A title cannot contain "/".');
      if (t.length > LIMITS.title) throw new Error(`Title too long (${t.length} > ${LIMITS.title}).`);
      if (this.children(node.parent).some((c) => c.id !== node.id && same(c.title, t))) throw new Error(`"${t}" already exists there.`);
      node.title = t;
    }
    if (p.summary !== undefined) {
      const s = norm(p.summary);
      if (!s) throw new Error('The summary cannot be empty.');
      if (s.length > LIMITS.summary) throw new Error(`Summary too long (${s.length} > ${LIMITS.summary} characters): keep it to what it is and why; details go in the note or in child nodes.`);
      node.summary = s;
    }
    let note = p.note !== undefined ? String(p.note || '').trim() : node.note;
    if (p.append) note = note ? `${note}\n${String(p.append).trim()}` : String(p.append).trim();
    if (note.length > LIMITS.note) throw new Error(`Note too long (${note.length} > ${LIMITS.note} characters): split it into child nodes.`);
    node.note = note;
    if (p.symbols !== undefined) {
      if (p.symbols.length > LIMITS.symbols) throw new Error(`At most ${LIMITS.symbols} symbols per node: link the most important ones.`);
      node.symbols = p.symbols;
    }
    if (p.mentions !== undefined) node.mentions = p.mentions.slice(0, LIMITS.mentions);
    if (p.links !== undefined) {
      if (p.links.length > LIMITS.links) throw new Error(`At most ${LIMITS.links} links per node.`);
      for (const l of p.links) if (!this.get(l.to)) throw new Error(`Link target ${l.to} does not exist.`);
      node.links = p.links;
    }
  }

  update(id, patch, by = '') {
    const node = this.get(id);
    if (!node) throw new Error('That node no longer exists.');
    if (patch.parent !== undefined && patch.parent !== node.parent) {
      if (patch.parent && (patch.parent === id || this.descendants(id).some((d) => d.id === patch.parent))) throw new Error('Cannot move a node under itself.');
      if (patch.parent && !this.get(patch.parent)) throw new Error('The new parent does not exist.');
      if (this.children(patch.parent).some((c) => same(c.title, patch.title ?? node.title))) throw new Error(`"${node.title}" already exists there.`);
      node.parent = patch.parent || null;
    }
    const before = JSON.stringify(node);
    this.applyPatch(node, patch);
    if (JSON.stringify(node) !== before || patch.reviewed) {
      node.updatedAt = Date.now();
      if (patch.symbols !== undefined || patch.reviewed) node.reviewedAt = node.updatedAt;
      node.by = by || node.by;
      this.onChange(node, 'update');
      this.saveSoon();
    }
    return node;
  }

  remove(id) {
    const node = this.get(id);
    if (!node) return 0;
    const gone = [node, ...this.descendants(id)];
    for (const n of gone) this.nodes.delete(n.id);
    for (const n of this.nodes.values()) n.links = (n.links || []).filter((l) => this.nodes.has(l.to));
    this.onChange(node, 'remove');
    this.saveSoon();
    return gone.length;
  }

  search(query, limit = 15) {
    const words = norm(query).toLowerCase().split(' ').filter(Boolean);
    const scored = [];
    for (const n of this.nodes.values()) {
      const title = n.title.toLowerCase();
      const hay = `${title}\n${n.summary}\n${n.note}\n${(n.symbols || []).map((s) => `${s.display} ${s.id}`).join(' ')}`.toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
      const score = words.reduce((s, w) => s + (title.includes(w) ? 3 : 0) + (n.summary.toLowerCase().includes(w) ? 1 : 0), 0);
      scored.push({ n, score });
    }
    scored.sort((a, b) => b.score - a.score || b.n.updatedAt - a.n.updatedAt);
    return { total: scored.length, nodes: scored.slice(0, limit).map((x) => x.n) };
  }

  /** Every symbol id anchored anywhere (for one hash lookup). */
  allSymbolIds(nodes = [...this.nodes.values()]) {
    return [...new Set(nodes.flatMap((n) => [...(n.symbols || []).map((s) => s.id), ...(n.mentions || []).flatMap((m) => m.ids || [])]))];
  }
}

/**
 * Names in a summary / note that may be code: `anything in backticks`, Type.Member, CamelCase words (PlanRoad).
 * The compiler decides which are code; the rest are just words.
 */
function extractMentions(text) {
  const s = String(text || '');
  const out = new Set();
  const add = (t) => {
    t = t.replace(/\(\)$/, '');
    if (t.length > 2 && t.length <= 120 && /[A-Z]/.test(t) && !/\.(cs|json|md|asmdef|asmref|txt|png|unity|prefab|asset|csproj|sln)$/i.test(t)) out.add(t);
  };
  for (const m of s.matchAll(/`([^`\n]{2,120})`/g)) for (const t of m[1].matchAll(/[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/g)) add(t[0]);
  for (const m of s.matchAll(/\b[A-Z][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+/g)) add(m[0]);
  for (const m of s.matchAll(/\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+\b/g)) add(m[0]);
  return [...out].slice(0, 120);
}

/** Compares the hashes a node was written with to the current ones: fresh / stale / missing per symbol. */
function freshness(node, current) {
  if (!current) return { state: 'unchecked', changed: [], missing: [], gone: [] };
  const changed = [];
  const missing = [];
  for (const s of node.symbols || []) {
    const now = current[s.id];
    if (!now) missing.push(s);
    else if (s.hash && now.hash !== s.hash) changed.push({ ...s, now });
  }
  // code the note names (not linked): only its disappearance makes the node stale
  const gone = (node.mentions || []).filter((m) => (m.ids || []).length && m.ids.every((id) => !current[id])).map((m) => m.name);
  return { state: missing.length || changed.length || gone.length ? 'stale' : 'fresh', changed, missing, gone };
}

module.exports = { MemoryStore, freshness, extractMentions, LIMITS };
