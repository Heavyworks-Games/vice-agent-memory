'use strict';
// replaceChildren / append write null as the text "null": skip empty slots everywhere
for (const name of ['replaceChildren', 'append']) {
  const orig = Element.prototype[name];
  Element.prototype[name] = function (...kids) {
    return orig.apply(this, kids.filter((k) => k !== null && k !== undefined && k !== false));
  };
}
// Code Memory tab: browse the tree (loaded a level at a time), read and edit nodes, see what is stale.

const $ = (id) => document.getElementById(id);
const inVice = !!window.vice;
const LIMITS = { summary: 280, note: 4000 };

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}

async function api(method, ...args) {
  if (!inVice) throw new Error('Open this tab inside Vice.');
  try {
    return await window.vice.invoke('api', method, ...args);
  } catch (err) {
    throw new Error(String((err && err.message) || err).replace(/^Error invoking remote method 'api': (Error: )?/, ''));
  }
}

let noticeTimer = null;
function say(text, bad = false) {
  const n = $('notice');
  n.hidden = !text;
  n.textContent = text || '';
  n.classList.toggle('bad', bad);
  clearTimeout(noticeTimer);
  if (text && !bad) noticeTimer = setTimeout(() => (n.hidden = true), 6000);
}

const ui = { root: '', selected: null, open: new Set(), fresh: {}, view: localStorage.getItem('view') || 'graph', graph: null, opened: '' };

// ------------------------------------------------------------------ roots

async function loadState() {
  const st = await api('state');
  const roots = st.roots;
  if (!roots.includes(ui.root)) ui.root = '';
  ui.root = ui.root || st.last || roots[0] || '';
  if (ui.root && ui.root !== st.last) api('setLast', ui.root);
  $('root').replaceChildren(...(roots.length ? roots.map((r) => h('option', { value: r, selected: r === ui.root }, r)) : [h('option', { value: '' }, 'No code base yet: Open folder…')]));
  $('featureNote').textContent = st.features.codeIntel
    ? 'Linked code is checked through Code Intel (only while it has the code base loaded; "Check stale" loads it).'
    : 'Install Code Intel to link nodes to code and get stale marks.';
  await renderTree();
}

// ------------------------------------------------------------------ tree

async function renderTree() {
  await renderTreeOnly();
  if (ui.view === 'graph') await renderGraph();
}

async function renderTreeOnly() {
  const box = $('tree');
  if (!ui.root) {
    box.replaceChildren();
    return;
  }
  const top = await api('children', ui.root, null);
  if (ui.opened !== ui.root) {
    ui.opened = ui.root;
    for (const t of top) ui.open.add(t.id);
  }
  box.replaceChildren(...(await Promise.all(top.map((n) => treeNode(n)))));
  if (!top.length) box.replaceChildren(h('div', { class: 'row muted' }, 'Empty. Add a system, or let an agent write one.'));
  checkFresh(top.map((n) => n.id));
}

async function treeNode(n) {
  const open = ui.open.has(n.id);
  const kids = h('div', { class: 'kids' });
  const badge = h('span', { class: 'badge-slot', 'data-id': n.id });
  const row = h(
    'div',
    {
      class: `trow${n.id === ui.selected ? ' sel' : ''}`,
      'data-id': n.id,
      onclick: () => {
        select(n.id);
        if (n.childCount && !ui.open.has(n.id)) toggle(n, wrap, kids);
      },
    },
    h('span', { class: 'twisty', onclick: (e) => { e.stopPropagation(); toggle(n, wrap, kids); } }, n.childCount ? (open ? '▾' : '▸') : ''),
    h('span', { class: 'ttitle' }, n.title),
    n.childCount ? h('span', { class: 'tcount' }, n.childCount) : null,
    badge,
  );
  const wrap = h('div', { class: 'tnode' }, row, kids);
  if (open && n.childCount) await fillKids(n, kids);
  paintBadge(badge, n.id);
  return wrap;
}

async function fillKids(n, kids) {
  const list = await api('children', ui.root, n.id);
  kids.replaceChildren(...(await Promise.all(list.map((c) => treeNode(c)))));
  checkFresh(list.map((c) => c.id));
}

async function toggle(n, wrap, kids) {
  if (!n.childCount) return;
  const tw = wrap.querySelector('.twisty');
  if (ui.open.has(n.id)) {
    ui.open.delete(n.id);
    kids.replaceChildren();
    tw.textContent = '▸';
  } else {
    ui.open.add(n.id);
    tw.textContent = '▾';
    await fillKids(n, kids);
  }
}

async function renderGraph() {
  if (!ui.root) return;
  if (!ui.graph) ui.graph = new MemoryGraph($('graphSvg'), { onSelect: (id) => select(id) });
  const data = await api('graph', ui.root);
  $('file').textContent = data.file;
  $('file').title = 'Where this memory is stored (one JSON file per code base). Click to copy.';
  $('graphEmpty').hidden = data.nodes.length > 0;
  ui.graph.setData(data);
  ui.graph.setSelected(ui.selected);
  ui.graph.setFresh(ui.fresh);
  facts(data.nodes.length);
  try {
    const r = await api('freshness', ui.root, data.nodes.map((n) => n.id), false);
    if (r.checked) {
      Object.assign(ui.fresh, r.map);
      ui.graph.setFresh(r.map);
    }
    facts(data.nodes.length, r.checked);
  } catch {
    /* stays unchecked */
  }
}

function facts(count, checked) {
  const stale = Object.values(ui.fresh).filter((f) => f && f.state === 'stale').length;
  $('facts').textContent = `${count} node${count === 1 ? '' : 's'}${checked === false ? ' · stale marks need Code Intel loaded' : stale ? ` · ${stale} stale` : checked ? ' · all match the code' : ''}`;
}

function setView(v) {
  ui.view = v;
  localStorage.setItem('view', v);
  document.body.dataset.view = v;
  for (const b of document.querySelectorAll('[data-view-btn]')) b.classList.toggle('on', b.dataset.viewBtn === v);
  if (v === 'graph') renderGraph();
}

function paintBadge(el, id) {
  const f = ui.fresh[id];
  el.replaceChildren(f && f.state === 'stale' ? h('span', { class: 'badge stale' }, 'stale') : '');
}

async function checkFresh(ids, start = false) {
  if (!ids.length) return;
  try {
    const r = await api('freshness', ui.root, ids, start);
    if (!r.checked) return;
    Object.assign(ui.fresh, r.map);
    for (const el of document.querySelectorAll('.badge-slot')) if (r.map[el.dataset.id]) paintBadge(el, el.dataset.id);
  } catch {
    /* the badges just stay empty */
  }
}

// ------------------------------------------------------------------ node

async function select(id) {
  ui.selected = id;
  for (const r of document.querySelectorAll('.trow')) r.classList.toggle('sel', r.dataset.id === id);
  if (ui.graph && ui.view === 'graph') ui.graph.setSelected(id);
  const n = await api('node', ui.root, id);
  if (!n) return;
  await checkFresh([id]);
  const f = ui.fresh[id];
  const d = $('detail');
  const freshBadge = !n.symbols.length ? null : f ? h('span', { class: `badge ${f.state}` }, f.state === 'fresh' ? 'code unchanged' : f.state === 'stale' ? 'stale' : 'not checked') : h('span', { class: 'badge unchecked' }, 'not checked');
  const changed = new Set(f && f.state === 'stale' ? f.changed.map((s) => s.id) : []);
  const missing = new Set(f && f.state === 'stale' ? f.missing.map((s) => s.id) : []);
  d.replaceChildren(
    h('div', { class: 'muted' }, n.path),
    h('div', { class: 'head' }, h('div', { class: 'title' }, n.title, freshBadge), h('div', { class: 'summary' }, n.summary)),
    h(
      'div',
      { class: 'chips' },
      h('span', { class: 'chip' }, `updated ${new Date(n.updatedAt).toLocaleString()}${n.by ? ` by ${n.by}` : ''}`),
      h('span', { class: 'chip mono' }, n.id),
    ),
    n.note ? h('div', { class: 'note' }, n.note) : null,
    n.symbols.length
      ? h('div', null, h('h3', null, 'Code'), h('div', { class: 'list' }, n.symbols.map((s) => h('div', { class: 'item' }, h('span', { class: 'what' }, missing.has(s.id) ? 'gone' : changed.has(s.id) ? 'changed' : s.kind || ''), h('span', null, `${s.display}  `, h('span', { class: 'muted mono' }, s.file || ''))))))
      : null,
    n.parts.length
      ? h('div', null, h('h3', null, `Parts (${n.parts.length})`), h('div', { class: 'list' }, n.parts.map((p) => h('div', { class: 'item', onclick: () => select(p.id) }, h('span', { class: 'what' }, p.childCount ? `${p.childCount} parts` : ''), h('span', null, h('b', null, p.title), h('span', { class: 'muted' }, `  ${p.summary}`))))))
      : null,
    n.links.length ? h('div', null, h('h3', null, 'See also'), h('div', { class: 'list' }, n.links.map((l) => h('div', { class: 'item', onclick: () => select(l.to) }, h('span', null, l.path))))) : null,
    n.linkedFrom.length ? h('div', null, h('h3', null, 'Linked from'), h('div', { class: 'list' }, n.linkedFrom.map((l) => h('div', { class: 'item', onclick: () => select(l.id) }, h('span', null, l.path))))) : null,
    n.sameCode.length
      ? h('div', null, h('h3', null, 'About the same code'), h('div', { class: 'list' }, n.sameCode.map((o) => h('div', { class: 'item', onclick: () => select(o.id) }, h('span', null, o.path, h('span', { class: 'muted' }, `  ${o.shared.slice(0, 3).join(', ')}${o.shared.length > 3 ? '…' : ''}`))))))
      : null,
    h(
      'div',
      { class: 'chips', style: 'margin-top:16px' },
      h('button', { class: 'ghost', onclick: () => editForm(n) }, 'Edit'),
      h('button', { class: 'ghost', onclick: () => newForm(n) }, '+ Part'),
      f && f.state === 'stale'
        ? h('button', { onclick: async () => { try { await api('review', ui.root, n.id); delete ui.fresh[n.id]; say('Marked reviewed: the current code is the new baseline.'); select(n.id); renderTree(); } catch (err) { say(err.message, true); } } }, 'Mark reviewed')
        : null,
      h('button', { class: 'ghost', onclick: async () => { if (!confirmRemove(n)) return; await api('remove', ui.root, n.id); ui.selected = null; renderTree(); $('detail').replaceChildren(); } }, 'Delete'),
    ),
  );
}

let pendingRemove = null;
function confirmRemove(n) {
  // two clicks instead of a blocking dialog
  if (pendingRemove === n.id) return true;
  pendingRemove = n.id;
  say(`Click Delete again to remove "${n.title}"${n.childCount ? ` and its ${n.childCount} parts` : ''}.`, true);
  setTimeout(() => (pendingRemove = null), 5000);
  return false;
}

function counted(el, max) {
  const c = h('div', { class: 'counter' });
  const upd = () => {
    c.textContent = `${el.value.length} / ${max}`;
    c.classList.toggle('over', el.value.length > max);
  };
  el.addEventListener('input', upd);
  upd();
  return c;
}

function editForm(n) {
  const title = h('input', { value: n.title });
  const summary = h('textarea', { rows: 3, value: n.summary });
  const note = h('textarea', { rows: 12, value: n.note });
  const symbols = h('input', { value: n.symbols.map((s) => s.id).join(', '), placeholder: 'names or ids, comma separated' });
  $('detail').replaceChildren(
    h('h2', null, 'Edit'),
    h('div', { class: 'form' }, h('label', null, 'Title'), title, h('label', null, 'Summary'), h('div', null, summary, counted(summary, LIMITS.summary)), h('label', null, 'Note'), h('div', null, note, counted(note, LIMITS.note)), h('label', null, 'Code'), symbols),
    h(
      'div',
      { class: 'chips' },
      h('button', { onclick: async () => {
        try {
          const patch = { title: title.value, summary: summary.value, note: note.value };
          if (symbols.value.trim() !== n.symbols.map((s) => s.id).join(', ')) patch.symbolsText = symbols.value;
          await api('save', ui.root, n.id, patch);
          delete ui.fresh[n.id];
          await renderTree();
          select(n.id);
        } catch (err) {
          say(err.message, true);
        }
      } }, 'Save'),
      h('button', { class: 'ghost', onclick: () => select(n.id) }, 'Cancel'),
    ),
  );
}

function newForm(parent) {
  const title = h('input', { placeholder: 'e.g. Unity mesh' });
  const summary = h('textarea', { rows: 3, placeholder: 'What it is and why (one or two sentences).' });
  $('detail').replaceChildren(
    h('h2', null, parent ? `New part of ${parent.title}` : 'New system'),
    h('div', { class: 'form' }, h('label', null, 'Title'), title, h('label', null, 'Summary'), h('div', null, summary, counted(summary, LIMITS.summary))),
    h(
      'div',
      { class: 'chips' },
      h('button', { onclick: async () => {
        try {
          const n = await api('create', ui.root, parent ? parent.id : null, title.value, summary.value);
          if (parent) ui.open.add(parent.id);
          await renderTree();
          select(n.id);
        } catch (err) {
          say(err.message, true);
        }
      } }, 'Create'),
      h('button', { class: 'ghost', onclick: () => (parent ? select(parent.id) : $('detail').replaceChildren()) }, 'Cancel'),
    ),
  );
  title.focus();
}

// ------------------------------------------------------------------ search

let searchTimer = null;
async function search() {
  const text = $('search').value.trim();
  if (!text) return renderTree();
  const r = await api('search', ui.root, text);
  $('tree').replaceChildren(
    ...r.nodes.map((n) => h('div', { class: 'row', onclick: () => select(n.id) }, h('div', { class: 'name' }, n.title), h('div', { class: 'where' }, n.path))),
    r.total ? null : h('div', { class: 'row muted' }, 'No match.'),
  );
}

// ------------------------------------------------------------------ wiring

$('root').addEventListener('change', () => {
  ui.root = $('root').value;
  ui.open.clear();
  ui.fresh = {};
  ui.selected = null;
  if (ui.graph) ui.graph.nodes = [];
  api('setLast', ui.root);
  renderTree();
});
$('open').addEventListener('click', async () => {
  try {
    const root = await api('pickFolder');
    if (root) {
      ui.root = root;
      api('setLast', root);
      loadState();
    }
  } catch (err) {
    say(err.message, true);
  }
});
$('newTop').addEventListener('click', () => (ui.root ? newForm(null) : say('Open a code base first.', true)));
$('checkStale').addEventListener('click', async () => {
  say('Checking every linked node against the code…');
  try {
    say(await api('stale', ui.root), false);
    ui.fresh = {};
    renderTree();
  } catch (err) {
    say(err.message, true);
  }
});
$('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(search, 180);
});

for (const b of document.querySelectorAll('[data-view-btn]')) b.addEventListener('click', () => setView(b.dataset.viewBtn));
$('fit').addEventListener('click', () => ui.graph && ui.graph.fit());
$('file').addEventListener('click', () => {
  navigator.clipboard.writeText($('file').textContent).then(() => say('Path copied.'), () => {});
});
let gsearchTimer = null;
$('gsearch').addEventListener('input', () => {
  clearTimeout(gsearchTimer);
  gsearchTimer = setTimeout(async () => {
    const text = $('gsearch').value.trim();
    if (!ui.graph) return;
    if (!text) return ui.graph.setMatch(null);
    const r = await api('search', ui.root, text);
    ui.graph.setMatch(new Set(r.nodes.map((n) => n.id)));
    $('gsearch').dataset.first = r.nodes[0] ? r.nodes[0].id : '';
  }, 180);
});
$('gsearch').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && $('gsearch').dataset.first) select($('gsearch').dataset.first);
  if (e.key === 'Escape') {
    $('gsearch').value = '';
    ui.graph && ui.graph.setMatch(null);
  }
});
document.body.dataset.view = ui.view;
for (const b of document.querySelectorAll('[data-view-btn]')) b.classList.toggle('on', b.dataset.viewBtn === ui.view);

if (inVice) {
  let changeTimer = null;
  // an agent wrote to a code base this tab did not list yet: list it (and show it if nothing was shown)
  window.vice.on('roots', () => loadState().catch(() => {}));
  window.vice.on('changed', (e) => {
    if (e && !ui.root && e.root) return loadState().catch(() => {});
    if (!e || (e.root || '').toLowerCase() !== ui.root.toLowerCase()) return;
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => {
      renderTree();
      if (ui.selected === e.id && e.why !== 'remove') select(e.id);
    }, 300);
  });
  loadState().catch((err) => say(err.message, true));
}
