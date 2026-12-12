'use strict';
// Graph view of the memory: every node at once. Lines: part of (solid), see also (dashed), same code (dotted).
// The layout is computed once per data change (no animation loop): pan, zoom and dragging only redraw.

/* exported MemoryGraph */
class MemoryGraph {
  constructor(svg, { onSelect }) {
    this.svg = svg;
    this.onSelect = onSelect;
    this.view = { x: 0, y: 0, k: 1 };
    this.nodes = [];
    this.edges = [];
    this.selected = null;
    this.hover = null;
    this.match = null; // Set of ids matching the search, or null
    this.fresh = {};
    this.ns = 'http://www.w3.org/2000/svg';
    this.root = this.el('g');
    this.edgeLayer = this.el('g', { class: 'g-edges' });
    this.nodeLayer = this.el('g', { class: 'g-nodes' });
    this.root.append(this.edgeLayer, this.nodeLayer);
    svg.append(this.root);
    this.wire();
  }

  el(tag, attrs = {}) {
    const e = document.createElementNS(this.ns, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    return e;
  }

  // ---------------------------------------------------------------- data + layout

  setData(data) {
    const prev = new Map(this.nodes.map((n) => [n.id, n]));
    const byId = new Map();
    const tops = data.nodes.filter((n) => !n.parent);
    const topOf = (n) => {
      let p = n;
      while (p.parent && byId.has(p.parent)) p = byId.get(p.parent);
      return p.id;
    };
    for (const n of data.nodes) byId.set(n.id, n);
    const desc = new Map();
    for (const n of data.nodes) for (let p = byId.get(n.parent); p; p = byId.get(p.parent)) desc.set(p.id, (desc.get(p.id) || 0) + 1);
    this.nodes = data.nodes.map((n) => {
      const old = prev.get(n.id);
      return {
        ...n,
        top: topOf(n),
        depth: (() => {
          let d = 0;
          for (let p = byId.get(n.parent); p; p = byId.get(p.parent)) d++;
          return d;
        })(),
        r: n.parent ? 5 + Math.min(10, Math.sqrt(desc.get(n.id) || 0) * 3) : 14 + Math.min(12, Math.sqrt(desc.get(n.id) || 0) * 2),
        x: old ? old.x : 0,
        y: old ? old.y : 0,
        pinned: old ? old.pinned : false,
      };
    });
    this.byId = new Map(this.nodes.map((n) => [n.id, n]));
    this.colors = new Map(tops.map((t, i) => [t.id, PALETTE[i % PALETTE.length]]));

    // edges
    const edges = [];
    const seen = new Set();
    const add = (a, b, kind, label) => {
      if (!this.byId.has(a) || !this.byId.has(b) || a === b) return;
      const key = a < b ? `${a}|${b}|${kind}` : `${b}|${a}|${kind}`;
      if (seen.has(key)) return;
      seen.add(key);
      edges.push({ a, b, kind, label });
    };
    for (const n of this.nodes) if (n.parent) add(n.parent, n.id, 'part');
    for (const n of this.nodes) for (const l of n.links || []) add(n.id, l.to, 'link');
    const bySym = new Map();
    for (const n of this.nodes)
      for (const s of n.symbols || []) {
        if (!bySym.has(s.id)) bySym.set(s.id, []);
        bySym.get(s.id).push(n.id);
      }
    for (const [sym, ids] of bySym) {
      if (ids.length < 2 || ids.length > 8) continue; // linked from everywhere = no information
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) add(ids[i], ids[j], 'code', sym);
    }
    // a "same code" line between a parent and its own part says nothing new
    this.edges = edges.filter((e) => e.kind !== 'code' || !edges.some((p) => p.kind === 'part' && ((p.a === e.a && p.b === e.b) || (p.a === e.b && p.b === e.a))));
    this.neighbors = new Map(this.nodes.map((n) => [n.id, new Set()]));
    for (const e of this.edges) {
      this.neighbors.get(e.a).add(e.b);
      this.neighbors.get(e.b).add(e.a);
    }
    if (this.nodes.some((n) => !prev.has(n.id))) this.layout(prev.size === 0);
    this.draw();
    if (prev.size === 0) this.fit();
  }

  /** Force layout, run to rest once. Starts from a radial tree so it settles fast and the same way every time. */
  layout(fresh) {
    const N = this.nodes;
    if (!N.length) return;
    const tops = N.filter((n) => !n.parent);
    const kids = new Map(N.map((n) => [n.id, []]));
    for (const n of N) if (n.parent && kids.has(n.parent)) kids.get(n.parent).push(n);
    const place = (n, angle, spread, dist) => {
      const list = kids.get(n.id);
      list.forEach((c, i) => {
        if (!fresh && (c.x || c.y)) return;
        const a = angle - spread / 2 + (spread * (i + 0.5)) / list.length;
        c.x = n.x + Math.cos(a) * dist;
        c.y = n.y + Math.sin(a) * dist;
        place(c, a, Math.min(spread, Math.PI / 1.5), dist * 0.75);
      });
    };
    tops.forEach((t, i) => {
      const a = (i / tops.length) * Math.PI * 2;
      if (fresh || !(t.x || t.y)) {
        t.x = Math.cos(a) * 260;
        t.y = Math.sin(a) * 260;
      }
      place(t, a, Math.PI * 1.2, 150);
    });
    const iters = N.length > 300 ? 120 : N.length > 120 ? 220 : 320;
    const E = this.edges.map((e) => ({ a: this.byId.get(e.a), b: this.byId.get(e.b), len: e.kind === 'part' ? 70 : e.kind === 'link' ? 190 : 230, w: e.kind === 'part' ? 0.08 : e.kind === 'link' ? 0.006 : 0.004 }));
    for (let it = 0; it < iters; it++) {
      const t = 1 - it / iters;
      for (let i = 0; i < N.length; i++) {
        const a = N[i];
        for (let j = i + 1; j < N.length; j++) {
          const b = N[j];
          let dx = a.x - b.x;
          let dy = a.y - b.y;
          let d2 = dx * dx + dy * dy;
          if (d2 < 0.01) {
            dx = (i % 7) - 3 + 0.1;
            dy = (j % 5) - 2 + 0.1;
            d2 = dx * dx + dy * dy;
          }
          const min = (a.r + b.r) * 2.2;
          const f = (1800 * t) / d2 + (d2 < min * min ? 0.5 : 0);
          const d = Math.sqrt(d2);
          const fx = (dx / d) * f * Math.min(d, 40);
          const fy = (dy / d) * f * Math.min(d, 40);
          if (!a.pinned) {
            a.x += fx;
            a.y += fy;
          }
          if (!b.pinned) {
            b.x -= fx;
            b.y -= fy;
          }
        }
      }
      for (const e of E) {
        const dx = e.b.x - e.a.x;
        const dy = e.b.y - e.a.y;
        const d = Math.sqrt(dx * dx + dy * dy) || 1;
        const f = ((d - e.len) / d) * e.w;
        if (!e.a.pinned) {
          e.a.x += dx * f;
          e.a.y += dy * f;
        }
        if (!e.b.pinned) {
          e.b.x -= dx * f;
          e.b.y -= dy * f;
        }
      }
      for (const n of N) {
        if (n.pinned) continue;
        n.x *= 0.995;
        n.y *= 0.995;
      }
    }
  }

  // ---------------------------------------------------------------- drawing

  draw() {
    const focus = this.hover || this.selected;
    const near = focus ? this.neighbors.get(focus) || new Set() : null;
    const lit = (id) => !focus || id === focus || near.has(id);
    const matched = (id) => !this.match || this.match.has(id);

    this.edgeLayer.replaceChildren(
      ...this.edges.map((e) => {
        const a = this.byId.get(e.a);
        const b = this.byId.get(e.b);
        const on = focus ? e.a === focus || e.b === focus : true;
        const line = this.el('line', { x1: a.x, y1: a.y, x2: b.x, y2: b.y, class: `g-edge ${e.kind}${on ? '' : ' dim'}${focus && on ? ' hot' : ''}${this.match && !(matched(e.a) && matched(e.b)) ? ' faded' : ''}` });
        if (e.label) line.append(Object.assign(this.el('title'), { textContent: `same code: ${e.label}` }));
        return line;
      }),
    );

    const showLabel = (n) => !n.parent || this.view.k > 0.75 || n.id === focus || (near && near.has(n.id)) || (this.match && this.match.has(n.id));
    this.nodeLayer.replaceChildren(
      ...this.nodes.map((n) => {
        const f = this.fresh[n.id];
        const g = this.el('g', {
          class: `g-node${lit(n.id) ? '' : ' dim'}${n.id === this.selected ? ' sel' : ''}${matched(n.id) ? '' : ' faded'}${f && f.state === 'stale' ? ' stale' : ''}`,
          transform: `translate(${n.x},${n.y})`,
          'data-id': n.id,
        });
        const color = this.colors.get(n.top) || PALETTE[0];
        g.append(
          this.el('circle', { r: n.r, fill: n.parent ? color.fill : color.strong, stroke: color.strong, class: 'g-dot' }),
        );
        if (f && f.state === 'stale') g.append(this.el('circle', { r: n.r + 4, class: 'g-stale' }));
        if (showLabel(n)) {
          const t = this.el('text', { y: n.r + 13, class: n.parent ? 'g-label' : 'g-label top' });
          t.textContent = n.title.length > 34 ? `${n.title.slice(0, 33)}…` : n.title;
          g.append(t);
        }
        const tip = this.el('title');
        tip.textContent = `${n.path}\n${n.summary}${n.symbols && n.symbols.length ? `\n${n.symbols.length} linked symbol${n.symbols.length === 1 ? '' : 's'}` : ''}`;
        g.append(tip);
        return g;
      }),
    );
    this.applyView();
  }

  applyView() {
    this.root.setAttribute('transform', `translate(${this.view.x},${this.view.y}) scale(${this.view.k})`);
  }

  fit() {
    if (!this.nodes.length) return;
    const xs = this.nodes.map((n) => n.x);
    const ys = this.nodes.map((n) => n.y);
    const [x0, x1, y0, y1] = [Math.min(...xs) - 60, Math.max(...xs) + 60, Math.min(...ys) - 40, Math.max(...ys) + 50];
    const w = this.svg.clientWidth || 800;
    const h = this.svg.clientHeight || 600;
    const k = Math.min(1.2, Math.max(0.2, Math.min(w / (x1 - x0), h / (y1 - y0))));
    this.view = { k, x: w / 2 - ((x0 + x1) / 2) * k, y: h / 2 - ((y0 + y1) / 2) * k };
    this.draw();
  }

  /** Centres a node without changing the zoom. */
  reveal(id) {
    const n = this.byId && this.byId.get(id);
    if (!n) return;
    const w = this.svg.clientWidth || 800;
    const h = this.svg.clientHeight || 600;
    const sx = n.x * this.view.k + this.view.x;
    const sy = n.y * this.view.k + this.view.y;
    if (sx < 40 || sy < 40 || sx > w - 40 || sy > h - 40) {
      this.view.x = w / 2 - n.x * this.view.k;
      this.view.y = h / 2 - n.y * this.view.k;
    }
  }

  setSelected(id) {
    this.selected = id;
    if (id) this.reveal(id);
    this.draw();
  }

  setMatch(ids) {
    this.match = ids;
    this.draw();
  }

  setFresh(map) {
    Object.assign(this.fresh, map);
    this.draw();
  }

  // ---------------------------------------------------------------- input

  wire() {
    const svg = this.svg;
    let drag = null; // { node | pan, sx, sy, moved }
    const pt = (e) => {
      const r = svg.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    svg.addEventListener('pointerdown', (e) => {
      const g = e.target.closest('.g-node');
      const p = pt(e);
      drag = g ? { node: this.byId.get(g.dataset.id), sx: p.x, sy: p.y, moved: false } : { pan: { ...this.view }, sx: p.x, sy: p.y, moved: false };
      svg.setPointerCapture(e.pointerId);
    });
    svg.addEventListener('pointermove', (e) => {
      const p = pt(e);
      if (!drag) {
        const g = e.target.closest('.g-node');
        const id = g ? g.dataset.id : null;
        if (id !== this.hover) {
          this.hover = id;
          this.draw();
        }
        return;
      }
      const dx = p.x - drag.sx;
      const dy = p.y - drag.sy;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      if (!drag.moved) return;
      if (drag.node) {
        drag.node.x = (p.x - this.view.x) / this.view.k;
        drag.node.y = (p.y - this.view.y) / this.view.k;
        drag.node.pinned = true;
        this.draw();
      } else {
        this.view.x = drag.pan.x + dx;
        this.view.y = drag.pan.y + dy;
        this.applyView();
      }
    });
    svg.addEventListener('pointerup', () => {
      if (drag && !drag.moved) {
        if (drag.node) this.onSelect(drag.node.id);
        else {
          this.selected = null;
          this.draw();
        }
      }
      drag = null;
    });
    svg.addEventListener('pointerleave', () => {
      if (this.hover) {
        this.hover = null;
        this.draw();
      }
    });
    svg.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const p = pt(e);
        const k = Math.min(4, Math.max(0.15, this.view.k * Math.exp(-e.deltaY * 0.0015)));
        const wx = (p.x - this.view.x) / this.view.k;
        const wy = (p.y - this.view.y) / this.view.k;
        const labelsChange = this.view.k > 0.75 !== k > 0.75;
        this.view = { k, x: p.x - wx * k, y: p.y - wy * k };
        if (labelsChange) this.draw();
        else this.applyView();
      },
      { passive: false },
    );
  }
}

// Colors per top-level system: readable on dark and light Vice themes.
const PALETTE = [
  { strong: '#5e81f4', fill: '#5e81f455' },
  { strong: '#2fb89a', fill: '#2fb89a55' },
  { strong: '#e0a43b', fill: '#e0a43b55' },
  { strong: '#c86bd8', fill: '#c86bd855' },
  { strong: '#e5725f', fill: '#e5725f55' },
  { strong: '#7fb347', fill: '#7fb34755' },
  { strong: '#4fb3d9', fill: '#4fb3d955' },
  { strong: '#d9739c', fill: '#d9739c55' },
];
