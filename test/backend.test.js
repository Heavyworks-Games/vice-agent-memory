'use strict';
// backend.js with mocked `vice` / `electron` and a fake Roslyn C#: the tree, budgets, stale marks.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vice-agent-memory-test-'));
const root = path.join(tmp, 'game');
fs.mkdirSync(path.join(root, '.git'), { recursive: true });
const storage = {};

// fake Roslyn C#: symbols with hashes we can change
const code = {
  'T:Game.RoadMeshBuilder': { display: 'RoadMeshBuilder', kind: 'class', file: 'unity/RoadMeshBuilder.cs', line: 10, hash: 'h1' },
  'M:Game.RoadMeshBuilder.Build': { display: 'RoadMeshBuilder.Build()', kind: 'method', file: 'unity/RoadMeshBuilder.cs', line: 40, hash: 'h2' },
  'M:Game.Planner.Plan': { display: 'Planner.Plan()', kind: 'method', file: 'src/Planner.cs', line: 5, hash: 'h3' },
};
let intelState = 'ready';
let intelStarted = 0;
const intel = {
  rootFor: (folder) => folder,
  status: () => ({ state: intelState }),
  hashes: (_root, ids) => {
    intelStarted++;
    return Object.fromEntries(ids.map((id) => [id, code[id] ? { hash: code[id].hash, display: code[id].display, file: code[id].file } : null]));
  },
  mentions: (_root, names) =>
    names.map((n) => {
      const ids = Object.entries(code).filter(([, s]) => s.display.split('(')[0] === n || s.display.split('(')[0].endsWith(`.${n}`)).map(([id]) => id);
      const dot = n.lastIndexOf('.');
      const typeExists = !ids.length && dot > 0 && Object.values(code).some((s) => s.kind === 'class' && s.display === n.slice(0, dot));
      return { name: n, ids, display: ids.length ? code[ids[0]].display : null, typeExists };
    }),
  resolve: (_root, refs) =>
    refs.map((r) => {
      const hits = Object.entries(code).filter(([id, s]) => id === r || s.display.split('(')[0] === r || s.display.split('(')[0].endsWith(`.${r}`) || s.display === r);
      if (hits.length === 1) return { query: r, id: hits[0][0], ...hits[0][1], symbols: [{ id: hits[0][0], ...hits[0][1] }] };
      return { query: r, error: hits.length ? 'ambiguous' : `No symbol matches "${r}".` };
    }),
};
const vice = {
  moduleId: 'agent-memory',
  dataDir: path.join(tmp, 'data'),
  ui: { send: () => {} },
  storage: { get: (k, f) => (k in storage ? JSON.parse(JSON.stringify(storage[k])) : f), set: (k, v) => (storage[k] = JSON.parse(JSON.stringify(v))) },
  log: () => {},
  exports: { handle: () => {} },
  modules: { isAvailable: (id) => id === 'roslyn', call: async (id, name, args) => intel[name](...args) },
  sessions: { get: async () => ({ cwd: root }) },
  on: () => {},
};
const electron = { app: { on: () => {} }, ipcMain: { handle: () => {} } };
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vice') return vice;
  if (request === 'electron') return electron;
  return origLoad.call(this, request, parent, isMain);
};
const { tools, TOOLS, storeFor } = require('../backend');
const meta = { sessionId: 's1', agent: 'claude' };

test('tool specs are few, valid and cheap', () => {
  let tok = 0;
  for (const t of TOOLS) {
    assert.match(`agent-memory_${t.name}`, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.equal(t.inputSchema.type, 'object');
    tok += Math.ceil(JSON.stringify({ name: t.name, description: t.description, inputSchema: t.inputSchema }).length / 4) + 8;
  }
  assert.equal(TOOLS.length, 4);
  assert.ok(tok < 1200, `${tok} tokens`);
});

test('an empty memory says how to start', async () => {
  assert.match(await tools.open({}, meta), /Empty\. Start with the main systems/);
});

test('nodes are created top-down, with summaries, and linked to code', async () => {
  await assert.rejects(tools.write({ node: 'Roads / Mesh' , summary: 'x' }, meta), /does not exist yet/);
  await assert.rejects(tools.write({ node: 'Roads' }, meta), /give it a summary/);
  assert.match(await tools.write({ node: 'Roads', summary: 'Road network: planning in the sim, meshes in Unity.' }, meta), /Created "Roads"/);
  const out = await tools.write({ node: 'Roads / Mesh', summary: 'Builds road meshes from planned segments. Lives in Unity only.', symbols: ['RoadMeshBuilder', 'RoadMeshBuilder.Build'] }, meta);
  assert.match(out, /linked to 2 symbols/);
  await tools.write({ node: 'Roads / Planning', summary: 'Sim-side road planning.', symbols: ['Planner.Plan'], links: ['Roads / Mesh'] }, meta);
  const store = storeFor(root);
  assert.equal(store.find('roads/mesh').symbols[0].hash, 'h1');
});

test('unknown or ambiguous symbols write nothing', async () => {
  await assert.rejects(tools.write({ node: 'Roads / Junctions', summary: 'x.', symbols: ['NoSuch'] }, meta), /No symbol matches "NoSuch"[\s\S]*Nothing was written/);
  assert.equal(storeFor(root).find('Roads / Junctions'), null);
});

test('open shows one node and only the titles below it', async () => {
  const top = await tools.open({}, meta);
  assert.match(top, /Roads — Road network: planning in the sim, meshes in Unity\. \[2 parts\]/);
  assert.doesNotMatch(top, /Builds road meshes/);
  const roads = await tools.open({ node: 'Roads' }, meta);
  assert.match(roads, /Mesh — Builds road meshes from planned segments\./);
  const mesh = await tools.open({ node: 'Roads / Mesh' }, meta);
  assert.match(mesh, /code \(code unchanged since written\)/);
  assert.match(mesh, /id T:Game.RoadMeshBuilder/);
  const plan = await tools.open({ node: 'Roads / Planning' }, meta);
  assert.match(plan, /see also: Roads \/ Mesh/);
});

test('long notes are cut to the budget unless full is asked', async () => {
  const long = Array.from({ length: 50 }, (_, i) => `Line ${i}: the mesh builder splits segments at junctions and caches strips.`).join('\n');
  await assert.rejects(tools.write({ node: 'Roads / Mesh', note: long + long }, meta), /Note too long/);
  await tools.write({ node: 'Roads / Mesh', note: long }, meta);
  const cut = await tools.open({ node: 'Roads / Mesh' }, meta);
  assert.match(cut, /note continues, \d+ more lines: open with full: true/);
  assert.ok(cut.length / 4 < 520, `answer stays near the budget (${Math.round(cut.length / 4)} tokens)`);
  const full = await tools.open({ node: 'Roads / Mesh', full: true }, meta);
  assert.match(full, /Line 49:/);
});

test('changed code marks a node stale; reviewed takes the new code as baseline', async () => {
  code['M:Game.RoadMeshBuilder.Build'].hash = 'h2-changed';
  const mesh = await tools.open({ node: 'Roads / Mesh' }, meta);
  assert.match(mesh, /STALE \(changed: RoadMeshBuilder\.Build\(\)\)/);
  const roads = await tools.open({ node: 'Roads' }, meta);
  assert.match(roads, /Mesh — .*\[1 stale\]/);
  const top = await tools.open({}, meta);
  assert.match(top, /Roads — .*\[1 stale\]/);
  assert.match(await tools.stale({}, meta), /1 of 2 linked nodes are stale:\n {2}Roads \/ Mesh: STALE \(changed: RoadMeshBuilder\.Build\(\)\)/);
  await tools.write({ node: 'Roads / Mesh', reviewed: true }, meta);
  assert.match(await tools.stale({}, meta), /All 2 linked nodes match the code/);
});

test('deleted code: stale, and reviewed refuses until the link is fixed', async () => {
  delete code['M:Game.Planner.Plan'];
  assert.match(await tools.open({ node: 'Roads / Planning' }, meta), /STALE \(gone: Planner\.Plan\(\)\)/);
  await assert.rejects(tools.write({ node: 'Roads / Planning', reviewed: true }, meta), /no longer exists/);
  await tools.write({ node: 'Roads / Planning', removeSymbols: ['M:Game.Planner.Plan'], reviewed: true }, meta);
  assert.match(await tools.open({ node: 'Roads / Planning' }, meta), /^(?![\s\S]*STALE)/);
});

test('when Roslyn C# is not loaded, open does not start it', async () => {
  intelState = 'stopped';
  const before = intelStarted;
  const mesh = await tools.open({ node: 'Roads / Mesh' }, meta);
  assert.match(mesh, /not checked against the code/);
  assert.equal(intelStarted, before);
  intelState = 'ready';
});

test('find, move, rename, remove; saved to disk', async () => {
  assert.match(await tools.find({ query: 'junctions strips' }, meta), /Roads \/ Mesh/);
  await tools.write({ node: 'Rendering', summary: 'Everything drawn on screen.' }, meta);
  await tools.write({ node: 'Roads / Mesh', moveTo: 'Rendering', title: 'Road meshes' }, meta);
  const store = storeFor(root);
  assert.ok(store.find('Rendering / Road meshes'));
  assert.match(await tools.write({ node: 'Rendering', remove: true }, meta), /Removed "Rendering" and its 1 parts/);
  store.flush();
  const data = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  assert.deepEqual(data.nodes.map((n) => n.title).sort(), ['Planning', 'Roads']);
});

test('the memory is a file in the project, without machine paths', () => {
  const store = storeFor(root);
  assert.equal(store.file, path.join(root, 'vice-memory', 'memory.json'));
  const data = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  assert.equal(data.root, undefined);
  assert.doesNotMatch(fs.readFileSync(store.file, 'utf8'), /vice-agent-memory-test-/);
});

test('a memory of the old Code Memory module moves into the project once', async () => {
  const other = path.join(tmp, 'other');
  fs.mkdirSync(path.join(other, '.git'), { recursive: true });
  const crypto = require('crypto');
  const old = path.join(path.dirname(vice.dataDir), 'code-memory', 'memory', `${crypto.createHash('sha1').update(path.resolve(other).toLowerCase()).digest('hex').slice(0, 16)}.json`);
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, JSON.stringify({ version: 1, root: other, nodes: [{ id: 'aaaaaaaaaa', parent: null, title: 'Old system', summary: 'Written before the move.', note: '', symbols: [], links: [], createdAt: 1, updatedAt: 1 }] }));
  assert.match(await tools.open({ root: other }, meta), /Old system — Written before the move\./);
  assert.ok(fs.existsSync(path.join(other, 'vice-memory', 'memory.json')));
  assert.ok(!fs.existsSync(old) && fs.existsSync(`${old}.moved`));
});

test('changes to the file from outside (git pull) are read again', async () => {
  const store = storeFor(root);
  store.flush();
  const data = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  data.nodes.push({ id: 'bbbbbbbbbb', parent: null, title: 'Pulled', summary: 'Came with a git pull.', note: '', symbols: [], links: [], createdAt: 1, updatedAt: 1 });
  fs.writeFileSync(store.file, JSON.stringify(data));
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(store.file, t, t);
  assert.match(await tools.open({}, meta), /Pulled — Came with a git pull\./);
});

test('code named in a note is tracked: gone code makes it stale, a wrong member is reported', async () => {
  code['T:Game.Grower'] = { display: 'Grower', kind: 'class', file: 'src/Grower.cs', line: 1, hash: 'g1' };
  code['M:Game.Grower.Tick'] = { display: 'Grower.Tick()', kind: 'method', file: 'src/Grower.cs', line: 5, hash: 'g2' };
  const out = await tools.write({ node: 'Growth', summary: 'Zones grow every tick.', note: 'Driven by `Grower.Tick`; Grower.Grow was the old name.' }, meta);
  assert.match(out, /names 1 piece of code it does not link .*: Grower\.Tick/);
  assert.match(out, /Not in the code .*: Grower\.Grow/);
  assert.match(await tools.open({ node: 'Growth' }, meta), /^(?![\s\S]*STALE)/);
  delete code['M:Game.Grower.Tick'];
  assert.match(await tools.open({ node: 'Growth' }, meta), /STALE \(the note names code that is gone: Grower\.Tick\)/);
  const stale = await tools.stale({}, meta);
  assert.match(stale, /Growth: STALE .*gone: Grower\.Tick.*names Grower\.Grow, not in the code/);
});
