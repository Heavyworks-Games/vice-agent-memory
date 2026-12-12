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

const ui = { root: '', selected: null, open: new Set(), fresh: {} };

// ------------------------------------------------------------------ roots

async function loadState() {
  const st = await api('state');
  const roots = st.roots;
  ui.root = ui.root || st.last || roots[0] || '';
  $('root').replaceChildren(...(roots.length ? roots.map((r) => h('option', { value: r, selected: r === ui.root }, r)) : [h('option', { value: '' }, 'No code base yet: Open folder…')]));
  $('featureNote').textContent = st.features.codeIntel
    ? 'Linked code is checked through Code Intel (only while it has the code base loaded; "Check stale" loads it).'
    : 'Install Code Intel to link nodes to code and get stale marks.';
  await renderTree();
}

// ------------------------------------------------------------------ tree

async function renderTree() {
  const box = $('tree');
  if (!ui.root) {
    box.replaceChildren();
    return;
  }
  const top = await api('children', ui.root, null);
  $('facts').textContent = '';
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
    { class: `trow${n.id === ui.selected ? ' sel' : ''}`, 'data-id': n.id, onclick: () => select(n.id) },
    h('span', { class: 'twisty', onclick: (e) => { e.stopPropagation(); toggle(n, wrap, kids); } }, n.childCount ? (open ? '▾' : '▸') : ''),
    h('span', null, n.title),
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
    n.links.length ? h('div', null, h('h3', null, 'See also'), h('div', { class: 'list' }, n.links.map((l) => h('div', { class: 'item', onclick: () => select(l.to) }, h('span', null, l.path))))) : null,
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

if (inVice) {
  let changeTimer = null;
  window.vice.on('changed', (e) => {
    if (!e || (e.root || '').toLowerCase() !== ui.root.toLowerCase()) return;
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => {
      renderTree();
      if (ui.selected === e.id && e.why !== 'remove') select(e.id);
    }, 300);
  });
  loadState().catch((err) => say(err.message, true));
}
