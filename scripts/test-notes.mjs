// Testes de Notes (domínio, formato, busca, persistência, serviço): node --test scripts/test-notes.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const N = require('../src/notes/note.js');
const E = require('../src/notes/edit.js');
const { serialize, parse } = require('../src/notes/format.js');
const { searchNotes, withinOne } = require('../src/notes/search.js');
const { createStore } = require('../electron/notes/store.js');
const { createNotesService, isExecutableAsset } = require('../electron/notes/service.js');

const tmp = () => mkdtempSync(path.join(tmpdir(), 'devkit-notes-'));
const titles = (rs) => rs.map((r) => r.title);

/* ─────────────── note ─────────────── */
test('displayTitle: title, else first text line without markdown', () => {
  assert.equal(N.displayTitle({ title: ' SQL ', content: 'x' }), 'SQL');
  assert.equal(N.displayTitle({ title: '', content: '\n\n## **Query** `top`\ncorpo' }), 'Query top');
  assert.equal(N.displayTitle({ title: '', content: '- [ ] revisar [[RM - WebService]]' }), 'revisar RM - WebService');
  assert.equal(N.displayTitle({ title: '', content: '```sql\nselect 1\n```\n' }), 'Sem título');
  assert.equal(N.displayTitle({ title: '', content: 'usar COALESCE #sql no RH #rm' }), 'usar COALESCE no RH');
  assert.equal(N.displayTitle({ title: '', content: '#sql #rm\nsegunda linha' }), 'segunda linha');
});

test('inlineTags ignore code, headings and # inside words', () => {
  const md = '# Título\nusar #SQL e #fluig.\nissue#12 não\n`#nao` e\n```\n#tambemnao\n```\n(#rm)';
  assert.deepEqual(N.inlineTags(md), ['sql', 'fluig', 'rm']);
  assert.deepEqual(N.allTags({ tags: ['#Docker', 'sql'], content: 'x #sql' }), ['docker', 'sql']);
});

test('wikiLinks and snippetCode', () => {
  assert.deepEqual(N.wikiLinks('ver [[SQL - Paginação]] e [[RM|web service]] `[[não]]`'), ['SQL - Paginação', 'RM']);
  const s = { content: 'Buscar último:\n```sql\nSELECT TOP 1 *\nFROM t\n```\ne\n~~~\nb\n~~~' };
  assert.equal(N.snippetCode(s), 'SELECT TOP 1 *\nFROM t\n\nb');
  assert.equal(N.snippetCode({ content: '  git log --oneline  \n' }), 'git log --oneline');
});

test('excerpt centers on the match and reports highlight ranges', () => {
  const long = 'a '.repeat(100) + 'use COALESCE aqui ' + 'b '.repeat(100);
  const ex = N.excerpt(long, ['coalesce']);
  assert.ok(ex.text.startsWith('…') && ex.text.endsWith('…'));
  const [s, e] = ex.ranges[0];
  assert.equal(ex.text.slice(s, e), 'COALESCE');
  assert.equal(N.excerpt('início', ['zzz']).text, 'início');
});

test('tasksOf: order, nesting, metadata, code blocks ignored; indexes match toggleTaskAt', () => {
  const md = '```\n- [ ] no código\n```\n- [ ] a @2026-10-02 !1 #x\n  - [x] b\n1. [ ] c\n- [ ]\n* texto normal';
  const t = N.tasksOf(md);
  assert.deepEqual(t.map((x) => [x.index, x.line, x.checked, x.text]), [
    [0, 3, false, 'a #x'], [1, 4, true, 'b'], [2, 5, false, 'c'], [3, 6, false, ''],
  ]);
  assert.equal(t[0].due, '2026-10-02');
  assert.equal(t[0].priority, 1);
  assert.equal(t[1].indent, 2);
  assert.equal(t[2].due, null);
  assert.deepEqual(N.taskStats(md), { open: 3, done: 1 });
  assert.equal(N.toggleTaskAt(md, 1), md.replace('- [x] b', '- [ ] b'));
  assert.deepEqual(N.tasksOf(''), []);
});

test('edit: Enter continues a task list, exits on an empty task, ignores code and plain lines', () => {
  const { continueList } = E;
  let r = continueList('- [ ] a', 7);
  assert.deepEqual(r, { value: '- [ ] a\n- [ ] ', start: 14, end: 14 });
  r = continueList('  - [x] feito', 13);
  assert.equal(r.value, '  - [x] feito\n  - [ ] ');
  r = continueList('1. [ ] um', 9);
  assert.equal(r.value, '1. [ ] um\n2. [ ] ');
  r = continueList('- [ ] ab', 7); // no meio do texto: quebra a linha
  assert.equal(r.value, '- [ ] a\n- [ ] b');
  r = continueList('x\n- [ ] ', 8);
  assert.deepEqual(r, { value: 'x\n', start: 2, end: 2 });
  assert.equal(continueList('texto', 5), null);
  assert.equal(continueList('- item', 6), null);
  assert.equal(continueList('```\n- [ ] a\n```', 11), null);
  assert.equal(continueList('- [ ] a', 3), null); // cursor dentro do prefixo
});

test('edit: insertBlock puts the text on its own line and moves the cursor after it', () => {
  assert.deepEqual(E.insertBlock('', 0, 0, '![i](x)'), { value: '![i](x)\n', start: 8, end: 8 });
  assert.deepEqual(E.insertBlock('ab', 1, 1, 'X'), { value: 'a\nX\nb', start: 4, end: 4 });
  assert.deepEqual(E.insertBlock('a\n\nb', 2, 2, 'X'), { value: 'a\nX\nb', start: 3, end: 3 });
  assert.deepEqual(E.insertBlock('a SEL b', 2, 5, 'X'), { value: 'a \nX\n b', start: 5, end: 5 });
});

const M = require('../src/notes/markup.js');
const T = require('../src/notes/templates.js');
const G = require('../src/notes/graph.js');

test('graph: buildGraph links by title/alias, no duplicates/self-loops, ghosts for missing notes, excluded notes out', () => {
  const notes = [
    { id: 'a', title: 'SQL Paginação', content: 'ver [[B]] e [[paginar-b]] e [[SQL Paginação]] e [[Falta]]' },
    { id: 'b', title: 'B', content: 'volta para [[sql paginacao]] `[[Código não conta]]`' },
    { id: 'c', title: 'Solta', content: 'nada' },
    { id: 't', title: 'Tpl', folder: 'Templates', content: '[[B]]' },
  ];
  const index = new Map([['sql paginacao', 'a'], ['b', 'b'], ['paginar-b', 'b'], ['solta', 'c'], ['tpl', 't']]);
  const g = G.buildGraph(notes, index, (n) => n.folder === 'Templates');
  assert.deepEqual(g.nodes.map((n) => n.id).sort(), ['a', 'b', 'c', 'ghost:falta']);
  assert.deepEqual(g.links.map((l) => [l.source, l.target].sort().join('-')).sort(), ['a-b', 'a-ghost:falta']);
  const deg = Object.fromEntries(g.nodes.map((n) => [n.id, n.degree]));
  assert.deepEqual(deg, { a: 2, b: 1, c: 0, 'ghost:falta': 1 });
  assert.equal(g.nodes.find((n) => n.ghost).title, 'Falta');

  const noOrph = G.filterGraph(g, { orphans: false });
  assert.ok(!noOrph.nodes.some((n) => n.id === 'c'));
  const noGhost = G.filterGraph(g, { ghosts: false });
  assert.ok(!noGhost.nodes.some((n) => n.ghost));
  assert.equal(noGhost.nodes.find((n) => n.id === 'a').degree, 1);   // grau recalculado
  assert.deepEqual(G.neighborhood(g, 'b', 1).nodes.map((n) => n.id).sort(), ['a', 'b']);
  assert.deepEqual(G.neighborhood(g, 'b', 2).nodes.map((n) => n.id).sort(), ['a', 'b', 'ghost:falta']);
  assert.deepEqual(G.neighborhood(g, 'x', 1), { nodes: [], links: [] });
});

test('graph: nodes carry task counts (snippets, ghosts and code blocks do not count)', () => {
  const notes = [
    { id: 'a', title: 'A', content: '- [x] um\n- [ ] dois\n- [X] três\n[[Falta]]\n```\n- [ ] no código\n```' },
    { id: 'b', title: 'B', content: 'sem tarefas' },
    { id: 's', title: 'S', type: 'snippet', content: '- [ ] modelo' },
  ];
  const g = G.buildGraph(notes, new Map([['a', 'a'], ['b', 'b'], ['s', 's']]));
  const by = Object.fromEntries(g.nodes.map((n) => [n.id, [n.tasksDone, n.tasksOpen]]));
  assert.deepEqual(by, { a: [2, 1], b: [0, 0], s: [0, 0], 'ghost:falta': [0, 0] });
});

test('graph: separate clusters settle apart (no overlap), loose notes form their own group, layout is deterministic', () => {
  const nodes = [], links = [];
  [12, 8, 20].forEach((size, c) => {
    for (let i = 0; i < size; i++) {
      nodes.push({ id: `c${c}n${i}` });
      if (i > 0) links.push({ source: `c${c}n${i}`, target: `c${c}n${Math.floor(i / 2)}` });
    }
  });
  for (let i = 0; i < 6; i++) nodes.push({ id: `solta${i}` });
  const settle = () => { const L = G.createLayout({ nodes, links }); while (G.step(L)); return L; };
  const L = settle();
  const groupOf = (n) => (n.id.startsWith('solta') ? 'solta' : n.id.split('n')[0]);
  const by = new Map();
  for (const n of L.nodes) { const k = groupOf(n); (by.get(k) || by.set(k, []).get(k)).push(n); }
  assert.deepEqual([...by.keys()].sort(), ['c0', 'c1', 'c2', 'solta']);
  assert.equal(new Set(L.nodes.map((n) => n.grp)).size, 4, 'um grupo por ilha + um para as soltas');
  const circle = (ns) => {
    const cx = ns.reduce((s, n) => s + n.x, 0) / ns.length, cy = ns.reduce((s, n) => s + n.y, 0) / ns.length;
    return { cx, cy, r: Math.max(...ns.map((n) => Math.hypot(n.x - cx, n.y - cy))) };
  };
  const cs = [...by.values()].map(circle);
  for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) {
    const gap = Math.hypot(cs[i].cx - cs[j].cx, cs[i].cy - cs[j].cy) - cs[i].r - cs[j].r;
    assert.ok(gap > 0, `grupos ${i} e ${j} se sobrepõem (folga ${gap.toFixed(0)})`);
  }
  assert.deepEqual(settle().nodes.map((n) => [n.x, n.y]), L.nodes.map((n) => [n.x, n.y]), 'mesmo grafo → mesmo desenho');
});

test('graph: layout settles without NaN, linked nodes end closer, pinned nodes stay, positions survive updates', () => {
  const nodes = Array.from({ length: 30 }, (_, i) => ({ id: 'n' + i }));
  const links = Array.from({ length: 10 }, (_, i) => ({ source: 'n' + i, target: 'n' + (i + 1) }));
  const L = G.createLayout({ nodes, links });
  L.nodes[29].fixed = true; L.nodes[29].x = 500; L.nodes[29].y = 500;
  let steps = 0;
  while (G.step(L) && steps < 2000) steps++;
  assert.ok(steps < 2000, 'o layout tem que esfriar e parar');
  assert.ok(L.nodes.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
  assert.deepEqual([L.nodes[29].x, L.nodes[29].y], [500, 500]);
  const dist = (a, b) => Math.hypot(L.nodes[a].x - L.nodes[b].x, L.nodes[a].y - L.nodes[b].y);
  const linked = links.reduce((s, _, i) => s + dist(i, i + 1), 0) / links.length;
  const loose = [[12, 20], [15, 25], [18, 27], [13, 22]].reduce((s, [a, b]) => s + dist(a, b), 0) / 4;
  assert.ok(linked < loose, `ligados ${linked.toFixed(0)} < soltos ${loose.toFixed(0)}`);

  // Novo nó: quem já existia não se mexe; o novo nasce perto do vizinho; o layout reaquece.
  const L2 = G.createLayout({ nodes: [...nodes, { id: 'novo' }], links: [...links, { source: 'n0', target: 'novo' }] }, L);
  assert.deepEqual([L2.nodes[3].x, L2.nodes[3].y], [L.nodes[3].x, L.nodes[3].y]);
  const nv = L2.nodes[L2.at.get('novo')];
  assert.ok(Math.hypot(nv.x - L.nodes[0].x, nv.y - L.nodes[0].y) <= G.LINK_LEN + 1);
  assert.ok(L2.alpha >= 0.5);
  assert.equal(G.createLayout({ nodes, links }, L).alpha, L.alpha); // nada mudou: continua parado
});

test('service: graph() reflects notes and [[links]], skips templates', async () => {
  const dir = tmp();
  try {
    const svc = createNotesService({ dir });
    await svc.init();
    const a = await svc.create({ title: 'A', content: 'ver [[B]]' });
    const b = await svc.create({ title: 'B', content: 'x' });
    await svc.createFolder('Templates');
    await svc.create({ title: 'T', content: '[[A]]', folder: 'Templates' });
    let g = svc.graph();
    assert.deepEqual(g.nodes.map((n) => n.title).sort(), ['A', 'B']);
    assert.deepEqual(g.links, [{ source: a.id, target: b.id }]);
    await svc.save({ id: b.id, title: 'B2' });                    // link agora aponta para "B", que não existe
    g = svc.graph();
    assert.ok(g.nodes.some((n) => n.ghost && n.title === 'B'));
    await svc.remove(a.id);
    assert.deepEqual(svc.graph().nodes.map((n) => n.title), ['B2']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('templates: variables, {{cursor}}, unknown kept, trailing empty vars trimmed', () => {
  const vars = T.templateVars(new Date(2026, 8, 29, 9, 5), { titulo: 'X' });
  assert.equal(vars.hoje, '2026-09-29');
  assert.equal(vars.data, '29/09/2026');
  assert.equal(vars.ontem, '28/09/2026');
  assert.equal(vars.amanha, '30/09/2026');
  assert.equal(T.templateVars(new Date(2026, 0, 1)).ontem, '31/12/2025');   // virada de ano
  assert.equal(T.templateVars(new Date(2026, 2, 1)).ontem, '28/02/2026');   // virada de mês
  assert.equal(T.templateVars(new Date(2026, 11, 31)).amanha, '01/01/2027');
  // Nome com ou sem acento, maiúsculas à vontade.
  assert.equal(T.applyTemplate('{{amanhã}} {{AMANHA}} {{ontem}}', vars).text, '30/09/2026 30/09/2026 28/09/2026\n');
  assert.equal(vars.hora, '09:05');
  assert.equal(vars.dia_semana, 'terça-feira');
  assert.equal(vars.data_extenso, 'terça-feira, 29 de setembro de 2026');
  assert.equal(vars.data_extenso_ontem, 'segunda-feira, 28 de setembro de 2026');
  assert.equal(vars.data_extenso_amanha, 'quarta-feira, 30 de setembro de 2026');
  assert.equal(T.templateVars(new Date(2026, 11, 31, 9, 5)).data_extenso_amanha, 'sexta-feira, 1 de janeiro de 2027');
  const r = T.applyTemplate('# {{ Titulo }} — {{data}}\n- [ ] {{cursor}}\n{{naoexiste}}\n{{vazio}}\n\n', { ...vars, vazio: '' });
  assert.equal(r.text, '# X — 29/09/2026\n- [ ] \n{{naoexiste}}\n');
  assert.equal(r.cursor, '# X — 29/09/2026\n- [ ] '.length);
  assert.equal(T.applyTemplate('sem cursor', vars).cursor, null);
  // Toda variável sugerida existe de verdade (ou é o {{cursor}} / vale só em snippets).
  for (const v of T.TEMPLATE_VARS) assert.ok(v.name === 'cursor' || v.snippetOnly || T.varKey(v.name) in vars, v.name);
  assert.equal(T.applyTemplate('{{clipboard}}', vars).text, '{{clipboard}}\n'); // em template fica literal
  assert.ok(T.isTemplateFolder('Templates') && T.isTemplateFolder('templates/Suporte') && !T.isTemplateFolder('Trabalho/Templates') && !T.isTemplateFolder(''));
});

test('edit: varQueryAt opens after "{" / "{{", not inside code with a single "{"; completeVar closes the braces', () => {
  const at = (s) => E.varQueryAt(s.replace('|^', ''), s.indexOf('|^'));
  assert.deepEqual(at('Aberto em {|^'), { start: 10, query: '', braces: 1 });
  assert.deepEqual(at('Aberto em {{da|^'), { start: 10, query: 'da', braces: 2 });
  assert.equal(at('{{data}} |^'), null);
  assert.equal(at('{{{|^'), null);
  assert.equal(at('```json\n{|^\n```'), null);                       // "{" em código: não sugere
  assert.deepEqual(at('```\n{{h|^\n```'), { start: 4, query: 'h', braces: 2 }); // "{{" em código: sugere
  assert.deepEqual(E.completeVar('em {da', 3, 6, 'data'), { value: 'em {{data}}', start: 11, end: 11 });
  assert.deepEqual(E.completeVar('em {{da}} x', 3, 7, 'data'), { value: 'em {{data}} x', start: 11, end: 11 });
  assert.deepEqual(E.completeVar('em {{da|ta}}'.replace('|', ''), 3, 7, 'hora'), { value: 'em {{hora}}', start: 11, end: 11 });
  assert.deepEqual(E.completeVar('{ x', 0, 1, 'cursor'), { value: '{{cursor}} x', start: 10, end: 10 });
  assert.deepEqual(at('até {amanh|^'), { start: 4, query: 'amanh', braces: 1 });   // letra com acento no nome
  assert.equal(E.completeVar('{{amanhã}}', 0, 7, 'amanhã').value, '{{amanhã}}');     // cursor em "{{amanh|ã}}": sem sobra
});

test('service: templates — list, create from template (vars, cursor, folder), template tasks stay out of Tarefas', async () => {
  const dir = tmp();
  try {
    const svc = createNotesService({ dir });
    await svc.init();
    await svc.createFolder('templates');                          // grafia diferente: é reaproveitada
    await svc.createFolder('Trabalho');
    const tpl = await svc.create({ title: 'Chamado {{data}}', content: '# Chamado\n- [ ] {{cursor}}\nAberto em {{hoje}}', tags: ['template', 'suporte'], folder: 'templates' });
    await svc.create({ title: 'Outra', content: 'fora' });
    assert.deepEqual(svc.templates().map((x) => x.id), [tpl.id]);
    assert.deepEqual(svc.tasks().filter((x) => x.noteId === tpl.id), []);
    assert.equal(await svc.ensureRootFolder('Templates'), 'templates');

    const { note, cursor } = await svc.fromTemplate(tpl.id, { folder: 'Trabalho' });
    const today = T.templateVars().hoje;
    assert.match(note.title, /^Chamado \d{2}\/\d{2}\/\d{4}$/);
    assert.equal(note.content, `# Chamado\n- [ ] \nAberto em ${today}\n`);
    assert.equal(cursor, '# Chamado\n- [ ] '.length);
    assert.equal(note.folder, 'Trabalho');
    assert.deepEqual(note.tags, ['suporte']);
    assert.equal((await svc.fromTemplate(tpl.id, { folder: 'templates' })).note.folder, ''); // nunca dentro de Templates
    const plain = await svc.create({ title: 'Reunião', content: 'Pauta:', folder: 'templates' });
    assert.equal((await svc.fromTemplate(plain.id)).note.title, '');   // título fixo não é copiado
    await assert.rejects(svc.fromTemplate(note.id), /não encontrado/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('markup: tab-separated paste (Excel/SSMS) becomes an aligned Markdown table', () => {
  const tsv = 'CODCOLIGADA\tNOME\tSALARIO\r\n1\tAna | RH\t1.234,50\r\n12\t"linha\ncom quebra"\tNULL\r\n';
  assert.equal(M.tableFromText(tsv), [
    '| CODCOLIGADA | NOME             |  SALARIO |',
    '| ----------: | ---------------- | -------: |',
    '|           1 | Ana \\| RH        | 1.234,50 |',
    '|          12 | linha com quebra |     NULL |',
  ].join('\n'));
  assert.equal(M.tableFromText('a\tb\nc\td'), '| a   | b   |\n| --- | --- |\n| c   | d   |');
});

test('markup: non-tables are left alone (single line, ragged rows, tab-indented code)', () => {
  assert.equal(M.tableFromText('a\tb'), null);
  assert.equal(M.tableFromText('a\tb\nc'), null);
  assert.equal(M.tableFromText('a\tb\tc\nd\te'), null);
  assert.equal(M.tableFromText('\tif (x)\n\treturn 1'), null);
  assert.equal(M.tableFromText('sem tab\nnenhum'), null);
});

test('markup: smartPaste inserts tables on their own block and links selected text to a pasted URL', () => {
  const r = M.smartPaste('antes\ndepois', 5, 5, 'a\tb\n1\t2');
  assert.equal(r.value, 'antes\n\n|   a |   b |\n| --: | --: |\n|   1 |   2 |\n\ndepois');
  const l = M.smartPaste('ver a doc aqui', 6, 9, ' https://tdn.totvs.com/x ');
  assert.deepEqual(l, { value: 'ver a [doc](https://tdn.totvs.com/x) aqui', start: 36, end: 36 });
  assert.equal(M.smartPaste('ver', 3, 3, 'https://a.com'), null);          // sem seleção → cola normal
  assert.equal(M.smartPaste('https://a.com', 0, 13, 'https://b.com'), null); // seleção já é URL
  assert.equal(M.smartPaste('a\nb', 0, 3, 'https://a.com'), null);        // várias linhas
  assert.equal(M.smartPaste('x', 0, 1, 'texto comum'), null);
  // Depois do Ctrl+K ("[doc](url)" com "url" selecionado), colar a URL só substitui — sem link aninhado.
  const k = M.makeLink('ver doc', 4, 7);
  assert.equal(M.smartPaste(k.value, k.start, k.end, 'https://a.com'), null);
});

test('markup: toggleWrap bolds/italicizes/codes, unwraps, trims the selection and handles empty selections', () => {
  assert.deepEqual(M.toggleWrap('um texto aqui', 3, 9, '**'), { value: 'um **texto** aqui', start: 3, end: 12 }); // "texto " → sem o espaço
  assert.deepEqual(M.toggleWrap('um **texto** aqui', 3, 12, '**'), { value: 'um texto aqui', start: 3, end: 8 });
  assert.deepEqual(M.toggleWrap('um **texto** aqui', 5, 10, '**'), { value: 'um texto aqui', start: 3, end: 8 });
  assert.deepEqual(M.toggleWrap('a **b** c', 4, 5, '*'), { value: 'a ***b*** c', start: 4, end: 7 }); // itálico dentro do negrito
  assert.deepEqual(M.toggleWrap('a *b* c', 3, 4, '*'), { value: 'a b c', start: 2, end: 3 });
  assert.deepEqual(M.toggleWrap('ab', 1, 1, '`'), { value: 'a``b', start: 2, end: 2 });
  assert.deepEqual(M.toggleWrap('a``b', 2, 2, '`'), { value: 'ab', start: 1, end: 1 });
  assert.deepEqual(M.toggleWrap('- um\n\n- [ ] dois', 0, 16, '**'), { value: '- **um**\n\n- [ ] **dois**', start: 0, end: 24 });
});

test('markup: makeLink and codeBlock', () => {
  assert.deepEqual(M.makeLink('ver doc', 4, 7), { value: 'ver [doc](url)', start: 10, end: 13 });
  assert.deepEqual(M.makeLink('ir https://a.com', 3, 16), { value: 'ir [](https://a.com)', start: 4, end: 4 });
  assert.equal(M.makeLink('abc', 1, 1), null);
  assert.deepEqual(M.codeBlock('x\nSELECT 1\nFROM t\ny', 4, 14), { value: 'x\n```\nSELECT 1\nFROM t\n```\ny', start: 5, end: 5 });
  assert.deepEqual(M.codeBlock('a\n\nb', 2, 2), { value: 'a\n```\n\n```\nb', start: 6, end: 6 });
  // Ctrl+Shift+K: trecho de uma linha → `inline`; sem seleção → bloco.
  assert.deepEqual(M.codeToggle('usar COALESCE aqui', 5, 13), { value: 'usar `COALESCE` aqui', start: 5, end: 15 });
  assert.deepEqual(M.codeToggle('a\n\nb', 2, 2).value, 'a\n```\n\n```\nb');
  // Dentro de bloco de código, colar tabela fica como veio.
  assert.equal(M.smartPaste('```\nx\n```', 4, 4, 'a\tb\n1\t2'), null);
});

test('edit: linkQueryAt opens after [[ and closes on ]], |, newline or inside code', () => {
  const at = (s) => E.linkQueryAt(s.replace('|^', ''), s.indexOf('|^'));
  assert.deepEqual(at('ver [[|^'), { start: 6, query: '' });
  assert.deepEqual(at('ver [[SQL Pag|^'), { start: 6, query: 'SQL Pag' });
  assert.deepEqual(at('a [[x]] e [[fl|^ fim'), { start: 12, query: 'fl' });
  assert.equal(at('ver [[SQL]] |^'), null);
  assert.equal(at('ver [[SQL|rót|^'), null);
  assert.equal(at('ver [[\nx|^'), null);
  assert.equal(at('ver [x|^'), null);
  assert.equal(at('```\n[[x|^\n```'), null);
  assert.equal(at('usar `[[x|^'), null);
  assert.deepEqual(at('`a` [[x|^'), { start: 6, query: 'x' });
});

test('edit: linkQueryAt reconhece ![[ (embed de diagrama) e só então devolve embed: true', () => {
  const at = (s) => E.linkQueryAt(s.replace('|^', ''), s.indexOf('|^'));
  assert.deepEqual(at('veja ![[|^'), { start: 8, query: '', embed: true });
  assert.deepEqual(at('![[Fl|^'), { start: 3, query: 'Fl', embed: true });
  assert.deepEqual(at('a ![[x]] e ![[Fluxo de apr|^ fim'), { start: 'a ![[x]] e ![['.length, query: 'Fluxo de apr', embed: true });
  assert.ok(!('embed' in at('ver [[x|^')), 'sem "!": o objeto é o de sempre');
  assert.ok(!('embed' in at('[[x|^')), '[[ no começo da linha: sem "!"');
  assert.ok(!('embed' in at('a!\n[[x|^')), '"!" na linha de cima não conta');
  assert.equal(at('usar `![[x|^'), null, 'dentro de código continua sem sugerir');
  // completar mantém o "!" que já estava no texto
  const q = at('veja ![[Flu|^');
  assert.equal(E.completeLink('veja ![[Flu', q.start, 11, 'Fluxo').value, 'veja ![[Fluxo]]');
});

test('edit: completeLink writes "title]]" and reuses an existing "]]"', () => {
  assert.deepEqual(E.completeLink('ver [[sq', 6, 8, 'SQL - Paginação'), { value: 'ver [[SQL - Paginação]]', start: 23, end: 23 });
  assert.deepEqual(E.completeLink('ver [[sq]] fim', 6, 8, 'SQL'), { value: 'ver [[SQL]] fim', start: 11, end: 11 });
  assert.deepEqual(E.completeLink('[[a', 2, 3, 'B'), { value: '[[B]]', start: 5, end: 5 });
});

test('note: replaceLinks renames links outside code, keeps labels, ignores other links', () => {
  const md = 'ver [[SQL Paginação]] e [[sql paginacao|aqui]] e [[Outra]]\n`[[SQL Paginação]]`\n```\n[[SQL Paginação]]\n```\nfim [[SQL Paginação]]';
  assert.equal(N.replaceLinks(md, 'SQL Paginação', 'SQL — Paginar'),
    'ver [[SQL — Paginar]] e [[SQL — Paginar|aqui]] e [[Outra]]\n`[[SQL Paginação]]`\n```\n[[SQL Paginação]]\n```\nfim [[SQL — Paginar]]');
  assert.equal(N.replaceLinks('[[a]]', 'a', ''), '[[a]]');
  assert.equal(N.replaceLinks('nada', 'a', 'b'), 'nada');
});

test('service: backlinks, linkRefs and renameLinks keep [[links]] connected', async () => {
  const dir = tmp();
  try {
    const svc = createNotesService({ dir });
    await svc.init();
    const target = await svc.create({ title: 'SQL Paginação', aliases: ['paginar'], content: 'OFFSET/FETCH' });
    const a = await svc.create({ title: 'A', content: 'intro\n- usar [[sql paginacao|a paginação]] no RM' });
    const b = await svc.create({ title: 'B', content: 'ver [[Paginar]]' });
    await svc.create({ title: 'C', content: '`[[SQL Paginação]]` em código não conta\n[[Outra]]' });
    await svc.save({ id: target.id, content: 'OFFSET/FETCH, ver [[SQL Paginação]]' }); // link para si mesma não conta
    const bl = svc.backlinks(target.id);
    assert.deepEqual(bl.map((x) => x.id).sort(), [a.id, b.id].sort());
    assert.equal(bl.find((x) => x.id === a.id).line, 'usar sql paginacao no RM');
    assert.deepEqual(svc.backlinks('nao-existe'), []);

    assert.equal(svc.linkRefs('SQL Paginação', target.id), 1);
    await svc.save({ id: target.id, title: 'SQL — Paginar' });
    assert.equal(await svc.renameLinks('SQL Paginação', 'SQL — Paginar', target.id), 1);
    assert.equal(svc.get(a.id).content, 'intro\n- usar [[SQL — Paginar|a paginação]] no RM');
    assert.equal(svc.get(target.id).content, 'OFFSET/FETCH, ver [[SQL Paginação]]'); // exceptId intacta
    assert.equal(svc.backlinks(target.id).length, 2);
    // "from" ainda resolve (é alias) → não mexe em nada.
    assert.equal(await svc.renameLinks('paginar', 'x', target.id), 0);
    assert.equal(svc.get(b.id).content, 'ver [[Paginar]]');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('service: history keeps the previous version at most once per gap, restoreVersion is itself undoable', async () => {
  const dir = tmp();
  try {
    let svc = createNotesService({ dir, historyGapMs: 60 * 60 * 1000 });
    await svc.init();
    const n = await svc.create({ title: 'SQL', content: 'v1' });
    assert.deepEqual(await svc.history(n.id), []);                  // nota nova: nada a guardar
    await svc.save({ id: n.id, content: 'v2' });                    // guarda v1
    await svc.save({ id: n.id, content: 'v3' });                    // dentro do intervalo: não guarda v2
    await svc.save({ id: n.id, pinned: true });                     // só metadado: não guarda
    let h = await svc.history(n.id);
    assert.equal(h.length, 1);
    assert.equal((await svc.version(n.id, h[0].stamp)).content, 'v1');
    assert.equal(h[0].title, 'SQL');
    assert.equal(h[0].chars, 2);

    // Intervalo zero: toda mudança guarda a anterior.
    svc = createNotesService({ dir, historyGapMs: 0 });
    await svc.init();
    await new Promise((r) => setTimeout(r, 5));
    await svc.save({ id: n.id, title: 'SQL 2', content: 'v4' });    // guarda v3
    h = await svc.history(n.id);
    assert.deepEqual(await Promise.all(h.map(async (v) => (await svc.version(n.id, v.stamp)).content)), ['v3', 'v1']);

    await new Promise((r) => setTimeout(r, 5));
    const back = await svc.restoreVersion(n.id, h[1].stamp);        // volta para v1 (título "SQL")
    assert.equal(back.content, 'v1');
    assert.equal(back.title, 'SQL');
    h = await svc.history(n.id);
    assert.equal((await svc.version(n.id, h[0].stamp)).content, 'v4'); // o estado de antes virou versão
    await assert.rejects(svc.version(n.id, '../../x'), /inválida/);
    assert.ok(!existsSync(path.join(dir, '.devkit', 'history', n.id, '..', '..', 'x.md')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('service: trash lists deleted notes, restores to the original folder, deletes forever and empties', async () => {
  const dir = tmp();
  try {
    const svc = createNotesService({ dir, historyGapMs: 0 });
    await svc.init();
    await svc.createFolder('Trabalho');
    await svc.createFolder('Trabalho/Fluig');
    const a = await svc.create({ title: 'Dataset', content: 'usar DatasetFactory', folder: 'Trabalho/Fluig' });
    const b = await svc.create({ title: 'Solta', content: 'raiz' });
    await svc.save({ id: b.id, content: 'raiz 2' });               // gera histórico para b
    const c = await svc.create({ title: 'Desfeita', content: 'x' });

    await svc.remove(a.id);
    await svc.remove(b.id);
    const snapC = svc.get(c.id);
    await svc.remove(c.id);
    await svc.restore(snapC);                                       // desfazer tira a cópia da lixeira
    let t = await svc.trashList();
    assert.deepEqual(t.map((x) => x.title).sort(), ['Dataset', 'Solta']);
    const itemA = t.find((x) => x.title === 'Dataset');
    assert.equal(itemA.folder, 'Trabalho/Fluig');
    assert.equal(itemA.content, 'usar DatasetFactory');
    assert.equal(itemA.exists, false);
    assert.ok(Date.now() - Date.parse(itemA.deletedAt) < 60000);   // mtime = hora da exclusão

    // Restaurar com a pasta apagada no meio do caminho: ela é recriada.
    await svc.removeFolder('Trabalho');
    const restored = await svc.restoreFromTrash(itemA.file);
    assert.equal(restored.id, a.id);
    assert.equal(restored.folder, 'Trabalho/Fluig');
    assert.ok(existsSync(path.join(dir, 'Trabalho', 'Fluig', a.id + '.md')));
    assert.ok(svc.folders().some((f) => f.path === 'Trabalho/Fluig'));

    // Cópia antiga na lixeira com o id de uma nota que existe → volta como cópia com id novo.
    const stale = (await svc.trashList()).length;
    const file = trashCopyOf(dir, restored);
    const staleItem = (await svc.trashList()).find((x) => x.file === file);
    assert.equal(staleItem.exists, true);
    assert.equal((await svc.trashList()).length, stale + 1);
    const dup = await svc.restoreFromTrash(file);
    assert.notEqual(dup.id, a.id);
    assert.equal(dup.title, 'Dataset (restaurada)');
    assert.equal(svc.get(a.id).title, 'Dataset');                   // a original não foi tocada

    // Excluir de vez apaga também o histórico de quem só existia na lixeira.
    const itemB = (await svc.trashList()).find((x) => x.id === b.id);
    assert.ok(existsSync(path.join(dir, '.devkit', 'history', b.id)));
    await svc.deleteFromTrash(itemB.file);
    assert.ok(!existsSync(path.join(dir, '.devkit', 'history', b.id)));
    await assert.rejects(svc.restoreFromTrash('../x.md'), /inválido/);

    await svc.remove(c.id);
    assert.ok((await svc.trashList()).length >= 1);
    assert.equal(await svc.trashCount(), (await svc.trashList()).length); // contador da lateral = itens da lixeira
    assert.ok((await svc.emptyTrash()) >= 1);
    assert.deepEqual(await svc.trashList(), []);
    assert.equal(await svc.trashCount(), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** Coloca em .trash uma cópia (mesmo id) de uma nota que continua existindo — como sobrava antes do "desfazer" limpar. */
function trashCopyOf(dir, note) {
  const { folder, tagsAll, ...clean } = note;
  mkdirSync(path.join(dir, '.trash'), { recursive: true });
  writeFileSync(path.join(dir, '.trash', 'copia-antiga.md'), serialize(N.createNote(clean)));
  return 'copia-antiga.md';
}

test('service: saveImage writes to .assets (hidden from folders), validates type/size, resolves asset paths', async () => {
  const dir = tmp();
  try {
    const svc = createNotesService({ dir });
    await svc.init();
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const { path: ref } = await svc.saveImage({ bytes, mime: 'image/png' });
    assert.match(ref, /^\.assets\/\d{4}-\d{2}-\d{2}-\d{6}-[0-9a-f]{4}\.png$/);
    assert.deepEqual([...readFileSync(path.join(dir, ref))], [...bytes]);
    assert.equal(svc.assetFile(ref), path.join(dir, ref));
    const b = await svc.saveImage({ bytes, mime: 'image/png' });
    assert.notEqual(b.path, ref);
    await assert.rejects(svc.saveImage({ bytes, mime: 'image/svg+xml' }), /não suportado/);
    await assert.rejects(svc.saveImage({ bytes: new Uint8Array(0), mime: 'image/png' }), /vazia/);
    await assert.rejects(svc.saveImage({ bytes: new Uint8Array(20 * 1024 * 1024 + 1), mime: 'image/jpeg' }), /grande demais/);
    for (const bad of ['.assets/../x.md', '../x.png', 'a/b.png', '.assets/', 'C:/x.png']) assert.throws(() => svc.assetFile(bad), /inválido/);
    await svc.init();
    assert.deepEqual(svc.folders(), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('service: saveAttachment stores any file type in .assets, keeps the original name as label, validates size', async () => {
  const dir = tmp();
  try {
    const svc = createNotesService({ dir });
    await svc.init();
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 1, 2]);
    const a = await svc.saveAttachment({ bytes, name: 'Relatório Março.PDF' });
    assert.match(a.path, /^\.assets\/\d{4}-\d{2}-\d{2}-\d{6}-[0-9a-f]{4}\.pdf$/);
    assert.equal(a.name, 'Relatório Março.PDF');
    assert.deepEqual([...readFileSync(path.join(dir, a.path))], [...bytes]);
    assert.equal((await svc.saveAttachment({ bytes, name: 'semextensao' })).path.endsWith('.bin'), true);
    assert.match((await svc.saveAttachment({ bytes, name: 'C:\\x\\run.bat' })).name, /run\.bat$/);
    await assert.rejects(svc.saveAttachment({ bytes: new Uint8Array(0), name: 'a.zip' }), /vazio/);
    await assert.rejects(svc.saveAttachment({ bytes: new Uint8Array(50 * 1024 * 1024 + 1), name: 'a.zip' }), /grande demais/);
    assert.equal(svc.assetFile(a.path), path.join(dir, a.path));
    assert.equal(isExecutableAsset('x/.assets/a.BAT'), true);
    assert.equal(isExecutableAsset('a.pdf'), false);
    await svc.init();
    assert.deepEqual(svc.folders(), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('attachments: previewKind classifies by extension; executables never preview as text', () => {
  const A = require('../src/notes/attachments.js');
  const kinds = { 'a.PNG': 'image', 'a.pdf': 'pdf', 'a.mp3': 'audio', 'a.mp4': 'video', 'a.json': 'text', 'a.csv': 'text', 'a.md': 'text', 'a.zip': 'other', 'a.bin': 'other', semext: 'other', 'a.bat': 'exec', 'a.js': 'exec', 'a.ps1': 'exec', 'a.lnk': 'exec' };
  for (const [name, kind] of Object.entries(kinds)) assert.equal(A.previewKind(name), kind, name);
  const groups = { 'a.pdf': 'pdf', 'a.mp4': 'video', 'a.mp3': 'audio', 'a.PNG': 'image', 'a.docx': 'doc', 'a.xlsx': 'sheet', 'a.csv': 'sheet', 'a.pptx': 'slides', 'a.zip': 'archive', 'a.json': 'code', 'a.txt': 'text', 'a.bat': 'exec', 'a.xyz': 'other' };
  for (const [name, g] of Object.entries(groups)) assert.equal(A.visualKind(name), g, name);
  for (const g of new Set(Object.values(groups))) assert.ok(A.KIND_ICON[g], g);
  assert.deepEqual([...A.THUMB_KINDS].sort(), ['doc', 'pdf', 'sheet', 'slides', 'video']);
  assert.equal(A.mimeFor('x.pdf'), 'application/pdf');
  assert.equal(A.mimeFor('x.m4a'), 'audio/mp4');
  assert.equal(A.mimeFor('x.zip'), '');
  assert.equal(A.formatSize(512), '512 B');
  assert.equal(A.formatSize(1536), '1,5 KB');
  assert.equal(A.formatSize(5 * 1024 * 1024), '5 MB');
});

test('service: readAsset returns metadata, reads text as UTF-8 (BOM stripped, truncated by max), never reads other kinds', async () => {
  const dir = tmp();
  try {
    const svc = createNotesService({ dir });
    await svc.init();
    const txt = await svc.saveAttachment({ bytes: Buffer.from('﻿olá, mundo\nsegunda linha', 'utf8'), name: 'nota.txt' });
    const r = await svc.readAsset(txt.path);
    assert.deepEqual({ kind: r.kind, text: r.text, truncated: r.truncated }, { kind: 'text', text: 'olá, mundo\nsegunda linha', truncated: false });
    assert.match(r.name, /\.txt$/);
    const cut = await svc.readAsset(txt.path, { max: 5 });
    assert.equal(cut.truncated, true);
    assert.equal(cut.text.length > 0 && cut.text.length <= 5, true);
    const pdf = await svc.saveAttachment({ bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]), name: 'a.pdf' });
    const p = await svc.readAsset(pdf.path);
    assert.deepEqual({ kind: p.kind, size: p.size, text: p.text }, { kind: 'pdf', size: 4, text: undefined });
    const bat = await svc.saveAttachment({ bytes: Buffer.from('echo oi'), name: 'x.bat' });
    assert.equal((await svc.readAsset(bat.path)).text, undefined);
    await assert.rejects(svc.readAsset('.assets/2000-01-01-000000-ffff.txt'), /não encontrado/);
    assert.throws(() => svc.assetFile('.assets/../x.txt'), /inválido/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('attachments: assetRefs finds .assets/<nome> in images, links and code; ignores traversal and other paths', () => {
  const { assetRefs } = require('../src/notes/attachments.js');
  const md = '![a](.assets/2026-01-01-000000-aaaa.png) [b](.assets/2026-01-01-000000-bbbb.pdf)\n`.assets/x.zip` ![r](.assets/2026-01-01-000000-aaaa.png)\n![t](.assets/../segredo.png) [c](assets/y.png) ![d](https://a.com/.assets/z.png)';
  assert.deepEqual([...assetRefs(md)].sort(), ['2026-01-01-000000-aaaa.png', '2026-01-01-000000-bbbb.pdf', 'x.zip', 'z.png']);
  assert.deepEqual([...assetRefs('')], []);
  assert.deepEqual([...assetRefs(null)], []);
});

test('service: orphanAssets/cleanAssets only touch files no live or trashed note uses, and spare the last 10 minutes', async () => {
  const dir = tmp();
  try {
    const svc = createNotesService({ dir });
    await svc.init();
    const bytes = Buffer.from('x');
    const mk = async (name) => (await svc.saveAttachment({ bytes, name })).path;
    const [used, inTrash, orphan, fresh] = [await mk('a.pdf'), await mk('b.pdf'), await mk('c.pdf'), await mk('d.pdf')];
    const old = new Date(Date.now() - 60 * 60 * 1000);
    for (const p of [used, inTrash, orphan]) utimesSync(path.join(dir, p), old, old);
    await svc.create({ title: 'viva', content: `[a](${used})` });
    const t = await svc.create({ title: 'apagada', content: `[b](${inTrash})` });
    await svc.remove(t.id);

    const r = await svc.orphanAssets();
    assert.deepEqual(r.files.map((f) => '.assets/' + f.name), [orphan]); // a nota viva, a da Lixeira e o arquivo novo ficam
    assert.equal(r.count, 1);
    assert.equal(r.bytes, 1);
    assert.deepEqual(await svc.cleanAssets(), { removed: 1, bytes: 1 });
    for (const p of [used, inTrash, fresh]) assert.ok(existsSync(path.join(dir, p)), p);
    assert.ok(!existsSync(path.join(dir, orphan)));
    assert.equal((await svc.orphanAssets()).count, 0);
    assert.deepEqual(await svc.cleanAssets(), { removed: 0, bytes: 0 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('service: deleting a note for good removes its attachments, keeps shared ones; trash and restore keep everything', async () => {
  const dir = tmp();
  try {
    const svc = createNotesService({ dir });
    await svc.init();
    const bytes = Buffer.from('x');
    const mk = async (name) => (await svc.saveAttachment({ bytes, name })).path;
    const [own, shared, own2, shared2] = [await mk('own.pdf'), await mk('shared.pdf'), await mk('own2.png'), await mk('shared2.png')];
    const has = (p) => existsSync(path.join(dir, p));
    await svc.create({ title: 'outra viva', content: `[s](${shared}) ![s2](${shared2})` });
    const x = await svc.create({ title: 'X', content: `[o](${own}) [s](${shared})` });

    await svc.remove(x.id); // só vai para a Lixeira: nada some
    assert.ok(has(own) && has(shared));
    const [item] = await svc.trashList();
    await svc.restoreFromTrash(item.file); // restaurar traz a nota com os anexos
    assert.ok(has(own) && has(shared));

    await svc.remove(x.id);
    await svc.deleteFromTrash((await svc.trashList())[0].file); // excluir de vez
    assert.ok(!has(own), 'anexo só da nota X sai');
    assert.ok(has(shared), 'anexo usado por outra nota fica');

    const z = await svc.create({ title: 'Z', content: `![o](${own2}) ![s](${shared2})` });
    await svc.remove(z.id);
    assert.equal(await svc.emptyTrash(), 1);
    assert.ok(!has(own2), 'esvaziar a Lixeira também remove');
    assert.ok(has(shared2));
    await svc.init();
    assert.deepEqual(svc.folders(), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('edit: toggleTaskLines cycles text → open → done → text, also for selections', () => {
  const { toggleTaskLines: tg } = E;
  let r = tg('comprar leite', 3, 3);
  assert.deepEqual(r, { value: '- [ ] comprar leite', start: 9, end: 9 });
  r = tg('- [ ] comprar', 8, 8);
  assert.equal(r.value, '- [x] comprar');
  r = tg('- [x] comprar', 9, 9);
  assert.equal(r.value, 'comprar');
  assert.equal(r.start, 3);
  assert.equal(tg('- item', 4, 4).value, '- [ ] item');
  assert.equal(tg('1. item', 4, 4).value, '1. [ ] item');
  assert.equal(tg('', 0, 0).value, '- [ ] ');
  const md = 'a\n\nb\n- [x] c';
  assert.equal(tg(md, 0, md.length).value, '- [ ] a\n\n- [ ] b\n- [x] c');
  assert.equal(tg('```\nx\n```', 5, 5), null);
});

test('edit: "[] "/"todo " become a task and @hoje/@amanha become dates', () => {
  const { expandOnSpace: ex } = E;
  assert.deepEqual(ex('[]', 2), { value: '- [ ] ', start: 6, end: 6 });
  assert.equal(ex('  todo', 6).value, '  - [ ] ');
  assert.equal(ex('a todo', 6), null);
  const now = new Date(2026, 9, 31, 12); // 31/10/2026
  assert.equal(ex('- [ ] pagar @hoje', 17, now).value, '- [ ] pagar @2026-10-31 ');
  assert.equal(ex('- [ ] pagar @amanha', 19, now).value, '- [ ] pagar @2026-11-01 ');
  assert.equal(ex('a@hoje', 6, now), null);
});

test('folders: name validation (Windows-safe), path helpers and tree', () => {
  const F = require('../src/notes/folders.js');
  for (const ok of ['Trabalho', 'Fluig 2026', 'ação_1', 'a.b']) assert.equal(F.validFolderName(ok), null, ok);
  for (const bad of ['', '  ', ' x', 'x ', 'a/b', 'a\\b', 'a:b', 'a*', 'a?', 'a<b', '.oculta', '.trash', 'x.', 'CON', 'nul.txt', 'com1', 'a'.repeat(81)]) {
    assert.ok(F.validFolderName(bad), JSON.stringify(bad));
  }
  assert.equal(F.validFolderPath('a/b/c'), null);
  assert.ok(F.validFolderPath('a/../b'));
  assert.ok(F.validFolderPath('a/.trash'));
  assert.equal(F.normFolder('\\a//b\\c/'), 'a/b/c');
  assert.equal(F.folderOf('a/b/x.md'), 'a/b');
  assert.equal(F.folderOf('x.md'), '');
  assert.equal(F.baseName('a/b/x.md'), 'x.md');
  assert.equal(F.parentOf('a'), '');
  assert.equal(F.joinPath('a', '', 'b/c'), 'a/b/c');
  assert.ok(F.isDescendant('a/b', 'a') && !F.isDescendant('a', 'a') && !F.isDescendant('ab', 'a') && F.isDescendant('a', ''));
  const tree = F.buildTree([{ path: 'b/x', count: 2 }, { path: 'a', count: 1 }, { path: 'b', count: 0 }]);
  assert.deepEqual(tree.map((n) => [n.path, n.count, n.total]), [['a', 1, 1], ['b', 0, 2]]);
  assert.deepEqual(F.flattenTree(tree).map((n) => [n.path, n.depth]), [['a', 0], ['b', 0], ['b/x', 1]]);
  assert.deepEqual(F.buildTree([{ path: 'p/q', count: 1 }]).map((n) => [n.path, n.children[0].path]), [['p', 'p/q']]); // pai implícito
});

test('newId is sortable and file-safe', () => {
  const id = N.newId(new Date(2026, 8, 26, 14, 21, 0));
  assert.match(id, /^20260926-142100-[a-z0-9]{4}$/);
});

/* ─────────────── format ─────────────── */
test('serialize/parse round trip without loss', () => {
  const n = N.createNote({
    title: 'SQL — "NULL" handling: é', content: '# x\n\n---\ntexto com --- e: dois pontos\n', type: 'snippet',
    tags: ['sql', 'rm'], aliases: ['coalesce'], pinned: true, quick: false,
  });
  n.extra = { cssclass: 'wide' };
  const text = serialize(n);
  const back = parse(text, n.id + '.md');
  for (const k of ['id', 'title', 'content', 'type', 'tags', 'aliases', 'pinned', 'favorite', 'quick', 'created', 'updated']) assert.deepEqual(back[k], n[k], k);
  assert.deepEqual(back.extra, { cssclass: 'wide' });
  assert.equal(serialize(back), text);
});

test('parse tolerates files without front matter, CRLF, YAML lists and a leading <hr>', () => {
  const a = parse('Só texto\r\nlinha 2', 'minha-nota.md', new Date('2026-01-01T00:00:00Z'));
  assert.equal(a.id, 'minha-nota');
  assert.equal(a.content, 'Só texto\nlinha 2');
  assert.equal(a.created, '2026-01-01T00:00:00.000Z');
  const b = parse('---\ntitle: Git\ntags: [git, "cli"]\npinned: true\n---\ncorpo', 'b.md');
  assert.deepEqual([b.title, b.tags, b.pinned, b.content], ['Git', ['git', 'cli'], true, 'corpo']);
  const hr = parse('---\nisto não é front matter\n---\nfim', 'hr.md');
  assert.equal(hr.content, '---\nisto não é front matter\n---\nfim');
});

/* ─────────────── search ─────────────── */
const corpus = () => [
  N.createNote({ title: 'SQL — NULL handling', content: 'Use COALESCE(a, b) e ISNULL.\n#sql', updated: '2026-01-01' }),
  N.createNote({ title: 'Docker — comandos', content: 'docker compose up -d\ndocker ps', updated: '2026-01-02' }),
  N.createNote({ title: 'Docker — problemas comuns', content: 'volume sem permissão; compose antigo', updated: '2026-01-03' }),
  N.createNote({ title: 'Deploy — docker compose', content: 'passo a passo', updated: '2026-01-04' }),
  N.createNote({ title: 'PowerShell — npm.ps1 execution policy', content: 'Set-ExecutionPolicy RemoteSigned', aliases: ['npm bloqueado'], tags: ['powershell'], pinned: true, updated: '2025-12-01' }),
  N.createNote({ content: 'lembrar de usar COALESCE no relatório de RH', quick: true, updated: '2025-12-02' }),
  N.createNote({ title: 'Git — rebase', type: 'snippet', content: '```\ngit rebase -i HEAD~3\n```', tags: ['git'], updated: '2025-12-03' }),
];

test('content-only match (COALESCE) is found with an excerpt', () => {
  const r = searchNotes(corpus(), 'COALESCE');
  assert.deepEqual(titles(r).sort(), ['SQL — NULL handling', 'lembrar de usar COALESCE no relatório de RH'].sort());
  const sql = r.find((x) => x.title === 'SQL — NULL handling');
  assert.equal(sql.excerpt.text.slice(...sql.excerpt.ranges[0]), 'COALESCE');
});

test('"docker compose": title phrase > title words > content', () => {
  const r = titles(searchNotes(corpus(), 'docker compose'));
  assert.deepEqual(r, ['Deploy — docker compose', 'Docker — comandos', 'Docker — problemas comuns']);
});

test('multi-word, accents, typos, aliases, tags and type', () => {
  assert.equal(titles(searchNotes(corpus(), 'npm execution policy'))[0], 'PowerShell — npm.ps1 execution policy');
  assert.equal(titles(searchNotes(corpus(), 'relatorio'))[0], 'lembrar de usar COALESCE no relatório de RH');
  assert.ok(titles(searchNotes(corpus(), 'COALESE')).includes('SQL — NULL handling'));
  assert.equal(titles(searchNotes(corpus(), 'bloqueado'))[0], 'PowerShell — npm.ps1 execution policy');
  assert.equal(titles(searchNotes(corpus(), '#git'))[0], 'Git — rebase');
  assert.equal(titles(searchNotes(corpus(), 'snippet'))[0], 'Git — rebase');
  assert.deepEqual(searchNotes(corpus(), 'kubernetes'), []);
});

test('filters and empty query (most recent first)', () => {
  const c = corpus();
  assert.deepEqual(titles(searchNotes(c, '', { filter: { pinned: true } })), ['PowerShell — npm.ps1 execution policy']);
  assert.equal(searchNotes(c, '', { filter: { quick: true } }).length, 1);
  assert.equal(searchNotes(c, '', { filter: { type: 'snippet' } }).length, 1);
  assert.equal(searchNotes(c, '', { filter: { excludeType: 'snippet' } }).length, c.length - 1);
  assert.equal(searchNotes(c, '', { filter: { excludeType: 'diagram' } }).length, c.length);
  assert.equal(searchNotes(c, '', { filter: { tag: 'sql' } }).length, 1);
  assert.equal(searchNotes(c, '')[0].title, 'Deploy — docker compose');
});

test('withinOne edit distance', () => {
  assert.ok(withinOne('coalese', 'coalesce'));
  assert.ok(withinOne('coalescx', 'coalesce'));
  assert.ok(!withinOne('colase', 'coalesce'));
});

test('2,000 notes search in under 20 ms', () => {
  const words = ['sql', 'fluig', 'dataset', 'docker', 'git', 'rm', 'webservice', 'powershell', 'query', 'index'];
  const notes = Array.from({ length: 2000 }, (_, i) => N.createNote({
    title: `${words[i % 10]} — nota ${i}`,
    content: Array.from({ length: 60 }, (_, k) => words[(i + k) % 10] + ' texto ' + k).join('\n'),
  }));
  searchNotes(notes, 'aquecer'); // monta o cache de campos normalizados
  const t0 = performance.now();
  const r = searchNotes(notes, 'dataset webservice');
  const ms = performance.now() - t0;
  assert.ok(r.length > 0);
  assert.ok(ms < 20, 'levou ' + ms.toFixed(1) + ' ms');
});

/* ─────────────── store ─────────────── */
test('store: atomic write, load, concurrent writes keep the last, trash', async () => {
  const dir = tmp();
  try {
    const st = createStore(dir);
    const n = N.createNote({ title: 'A', content: 'v1' });
    await Promise.all([1, 2, 3, 4, 5].map((v) => st.write({ ...n, content: 'v' + v })));
    assert.equal(parse(readFileSync(path.join(dir, n.id + '.md'), 'utf8')).content, 'v5');
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
    writeFileSync(path.join(dir, 'solta.md'), 'nota criada fora do app');
    const { notes, errors } = await st.loadAll();
    assert.equal(notes.length, 2);
    assert.deepEqual(errors, []);
    await st.trash({ ...n, file: n.id + '.md' });
    assert.ok(!existsSync(path.join(dir, n.id + '.md')));
    assert.ok(existsSync(path.join(dir, '.trash', n.id + '.md')));
    await st.writeState({ viewed: [{ id: 'x' }] });
    assert.deepEqual(await st.readState(), { viewed: [{ id: 'x' }] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store: loadAll recurses, lists empty folders, skips dot-dirs, and same file name in two folders is fine', async () => {
  const dir = tmp();
  try {
    const st = createStore(dir);
    const mk = (rel, text) => { mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); writeFileSync(path.join(dir, rel), text); };
    mk('a.md', 'raiz');
    mk('Trabalho/a.md', 'em pasta');
    mk('Trabalho/Fluig/b.md', 'funda');
    mk('.trash/lixo.md', 'não carrega');
    mk('.git/x.md', 'não carrega');
    mk('Trabalho/leia.txt', 'não é nota');
    mkdirSync(path.join(dir, 'Vazia'));
    const { notes, errors, folders } = await st.loadAll();
    assert.deepEqual(errors, []);
    assert.deepEqual(folders, ['Trabalho', 'Trabalho/Fluig', 'Vazia']);
    assert.deepEqual(notes.map((n) => n.file).sort(), ['Trabalho/Fluig/b.md', 'Trabalho/a.md', 'a.md']);
    assert.equal(new Set(notes.map((n) => n.id)).size, 3); // ids derivados do caminho não colidem
    // write cria a subpasta; caminho fora da pasta das notas é recusado
    const n = N.createNote({ title: 'X', content: 'x' });
    await st.write({ ...n, file: 'Nova/Sub/' + n.id + '.md' });
    assert.ok(existsSync(path.join(dir, 'Nova', 'Sub', n.id + '.md')));
    assert.throws(() => st.write({ ...n, file: '../fora.md' }), /inválido|fora/);
    assert.throws(() => st.write({ ...n, file: 'a/../../fora.md' }), /inválido|fora/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store: move never overwrites, trash keeps the subfolder, folders can be created/renamed/removed', async () => {
  const dir = tmp();
  try {
    const st = createStore(dir);
    const a = N.createNote({ title: 'A', content: 'a' }), b = N.createNote({ title: 'B', content: 'b' });
    await st.write({ ...a, file: 'a.md' });
    await st.write({ ...b, file: 'P/a.md' });
    // mover a.md (raiz) para P/a.md que já existe → P/a (2).md
    assert.equal(await st.move({ ...a, file: 'a.md' }, 'P/a.md'), 'P/a (2).md');
    assert.equal(readFileSync(path.join(dir, 'P', 'a (2).md'), 'utf8').includes('title: "A"'), true);
    assert.ok(!existsSync(path.join(dir, 'a.md')));
    assert.equal(await st.move({ ...a, file: 'P/a (2).md' }, 'P/a (2).md'), 'P/a (2).md'); // mesmo lugar: nada a fazer
    await assert.rejects(st.move({ ...a, file: 'sumiu.md' }, 'Q/sumiu.md'), /não foi encontrado/);
    // trash mantém a subpasta
    await st.trash({ ...b, file: 'P/a.md' });
    assert.ok(existsSync(path.join(dir, '.trash', 'P', 'a.md')));
    // pastas
    await st.mkdir('P/Sub');
    await assert.rejects(st.mkdir('p/SUB'), /Já existe/); // sem diferenciar maiúsculas
    await st.renameDir('P/Sub', 'P/Outra');
    assert.ok(existsSync(path.join(dir, 'P', 'Outra')));
    await st.mkdir('P/Dois');
    await assert.rejects(st.renameDir('P/Outra', 'P/dois'), /Já existe/);
    await st.renameDir('P/Outra', 'P/OUTRA'); // só maiúsculas: permitido
    assert.ok(readdirSync(path.join(dir, 'P')).includes('OUTRA'));
    assert.equal(await st.rmdir('P'), false); // ainda tem nota
    assert.equal(await st.rmdir('P/OUTRA'), true);
    assert.equal(await st.rmdir('naoexiste'), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store: unreadable .md is skipped and reported, the rest loads', async () => {
  const dir = tmp();
  const fsp = require('node:fs/promises');
  const readFile = fsp.readFile;
  try {
    writeFileSync(path.join(dir, 'ok.md'), 'ok');
    writeFileSync(path.join(dir, 'ruim.md'), 'x');
    fsp.readFile = (f, ...a) => (String(f).endsWith('ruim.md') ? Promise.reject(new Error('EIO: falha de leitura')) : readFile(f, ...a));
    const { notes, errors } = await createStore(dir).loadAll();
    assert.deepEqual(notes.map((n) => n.id), ['ok']);
    assert.deepEqual(errors.map((e) => e.file), ['ruim.md']);
  } finally {
    fsp.readFile = readFile;
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ─────────────── service ─────────────── */
test('service: save/get/search/recent/links/remove/restore and broadcasts', async () => {
  const dir = tmp();
  const events = [];
  try {
    const svc = createNotesService({ dir, broadcast: (e) => events.push(e.type) });
    await svc.init();
    const empty = N.createNote();
    assert.equal(await svc.save({ id: empty.id, content: '   ' }), null); // Quick Note vazia não grava
    const q = N.createNote({ quick: true });
    const saved = await svc.save({ id: q.id, content: 'lembrar COALESCE #sql', quick: true });
    assert.equal(saved.quick, true);
    assert.deepEqual(saved.tagsAll, ['sql']);
    const promoted = await svc.save({ id: q.id, title: 'SQL — NULL handling' });
    assert.equal(promoted.quick, false);
    const before = promoted.updated;
    const again = await svc.save({ id: q.id, title: 'SQL — NULL handling' }); // sem mudança → não grava
    assert.equal(again.updated, before);
    const other = await svc.create({ title: 'Fluig — Dataset', content: 'ver [[sql — null handling]]', type: 'snippet' });
    assert.equal(svc.resolveLink('SQL — NULL HANDLING'), q.id);
    assert.equal(svc.search('coalesce')[0].id, q.id);
    svc.markViewed(other.id);
    const rec = svc.recent();
    assert.equal(rec.viewed[0].id, other.id);
    assert.equal(rec.edited.length, 2);
    assert.deepEqual(svc.tags(), [{ tag: 'sql', count: 1 }]);

    // Reabrir a pasta encontra tudo igual.
    await svc.flush();
    const svc2 = createNotesService({ dir });
    const info = await svc2.init();
    assert.equal(info.count, 2);
    assert.equal(svc2.get(q.id).title, 'SQL — NULL handling');
    assert.equal(svc2.recent().viewed[0].id, other.id);

    const snap = svc.get(other.id);
    await svc.remove(other.id);
    assert.equal(svc.get(other.id), null);
    await svc.restore(snap);
    assert.equal(svc.get(other.id).title, 'Fluig — Dataset');
    assert.deepEqual([...new Set(events)], ['saved', 'removed']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('service: write failure surfaces an error and keeps memory unchanged', async () => {
  const dir = tmp();
  try {
    const svc = createNotesService({ dir });
    await svc.init();
    const n = N.createNote();
    await svc.save({ id: n.id, content: 'v1' });
    svc.store.write = () => Promise.reject(new Error('EACCES: disco sem permissão'));
    await assert.rejects(svc.save({ id: n.id, content: 'v2' }), /EACCES/);
    assert.equal(svc.get(n.id).content, 'v1');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('service: tasks aggregate (order, filters), toggleTask and appendTask to the Inbox', async () => {
  const dir = tmp();
  try {
    const svc = createNotesService({ dir });
    await svc.init();
    const a = await svc.create({ title: 'A', content: '- [ ] sem data\n- [ ] urgente @2026-10-01 !1 #x\n- [x] feita', tags: ['proj'] });
    const b = await svc.create({ title: 'B', content: '- [ ] depois @2026-12-01\n```\n- [ ] código\n```' });
    await svc.create({ title: 'Snip', type: 'snippet', content: '- [ ] ignorada' });

    let open = svc.tasks();
    assert.deepEqual(open.map((t) => t.text), ['urgente #x', 'depois', 'sem data']); // vencimento, depois sem data
    assert.equal(open[0].noteId, a.id);
    assert.equal(svc.tasks({ status: 'done' }).length, 1);
    assert.equal(svc.tasks({ status: 'all' }).length, 4);
    assert.deepEqual(svc.tasks({ tag: 'proj' }).map((t) => t.text), ['urgente #x', 'sem data']);
    assert.deepEqual(svc.tasks({ tags: ['proj', 'nada'], tagMode: 'any' }).map((t) => t.text), ['urgente #x', 'sem data']); // qualquer uma
    assert.deepEqual(svc.tasks({ tags: ['proj', 'nada'] }), []);                                                           // todas (padrão)
    assert.deepEqual(svc.list().find((n) => n.id === a.id).tasksOpen, 2);

    await svc.toggleTask(a.id, 0);
    assert.match(svc.get(a.id).content, /^- \[x\] sem data/);
    assert.equal(svc.tasks().length, 2);
    await assert.rejects(svc.toggleTask('nope', 0), /não encontrada/);

    await svc.appendTask('revisar PR #42');
    await svc.appendTask('segunda');
    const inbox = svc.get(svc.resolveLink('Inbox'));
    assert.equal(inbox.content, '- [ ] revisar PR #42\n- [ ] segunda\n');
    assert.equal(svc.list().filter((n) => n.title === 'Inbox').length, 1);
    await assert.rejects(svc.appendTask('  '), /vazia/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('edit: expandDueWords troca @hoje/@amanha soltos pela data', () => {
  const now = new Date(2026, 11, 31, 10);
  assert.equal(E.expandDueWords('pagar @hoje !1', now), 'pagar @2026-12-31 !1');
  assert.equal(E.expandDueWords('@amanhã revisar e @AMANHA', now), '@2027-01-01 revisar e @2027-01-01');
  assert.equal(E.expandDueWords('email a@hoje.com @hojeX', now), 'email a@hoje.com @hojeX');
});

test('service: appendTask já grava @hoje como data', async () => {
  const dir = tmp();
  try {
    const svc = createNotesService({ dir });
    await svc.init();
    await svc.appendTask('ligar @hoje');
    assert.equal(svc.get(svc.resolveLink('Inbox')).content, `- [ ] ligar @${E.isoDate()}\n`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('service: toggleTask e appendTask simultâneos na mesma nota não perdem edição', async () => {
  const dir = tmp();
  try {
    const svc = createNotesService({ dir });
    await svc.init();
    // Sem Inbox: duas capturas ao mesmo tempo criam uma Inbox só, com as duas tarefas.
    await Promise.all([svc.appendTask('um'), svc.appendTask('dois')]);
    assert.equal(svc.list().filter((n) => n.title === 'Inbox').length, 1);
    const id = svc.resolveLink('Inbox');
    assert.equal(svc.get(id).content, '- [ ] um\n- [ ] dois\n');
    // Marcar (Início/Tarefas) e capturar (palette) sem esperar um pelo outro.
    await Promise.all([svc.toggleTask(id, 0), svc.appendTask('três'), svc.toggleTask(id, 1)]);
    assert.equal(svc.get(id).content, '- [x] um\n- [x] dois\n- [ ] três\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('service: folders — create, new note in folder, move, rename/move folder, remove + undo, filter', async () => {
  const dir = tmp();
  try {
    const events = [];
    const svc = createNotesService({ dir, broadcast: (e) => events.push(e.type) });
    await svc.init();
    assert.deepEqual(svc.folders(), []);

    await svc.createFolder('Trabalho');
    await svc.createFolder('Trabalho/Fluig');
    await assert.rejects(svc.createFolder('trabalho'), /Já existe/);       // sem diferenciar maiúsculas
    await assert.rejects(svc.createFolder('Nada/Sub'), /não existe/);      // pai inexistente
    await assert.rejects(svc.createFolder('a:b'), /caracteres/);
    await assert.rejects(svc.createFolder('../fora'), /./);
    assert.deepEqual(svc.folders(), [{ path: 'Trabalho', count: 0 }, { path: 'Trabalho/Fluig', count: 0 }]);

    // nota nova dentro de uma pasta; pasta inexistente cai na raiz; nota existente ignora `folder`
    const a = await svc.create({ title: 'A', content: 'a', folder: 'Trabalho/Fluig' });
    const b = await svc.create({ title: 'B', content: 'b', folder: 'Inexistente' });
    assert.equal(a.folder, 'Trabalho/Fluig');
    assert.equal(a.file, 'Trabalho/Fluig/' + a.id + '.md');
    assert.equal(b.folder, '');
    await svc.save({ id: b.id, content: 'b2', folder: 'Trabalho' });
    assert.equal(svc.get(b.id).folder, '');
    assert.ok(existsSync(path.join(dir, 'Trabalho', 'Fluig', a.id + '.md')));

    // filtro por pasta (exato) e resumo
    assert.deepEqual(svc.list({ folder: 'Trabalho/Fluig' }).map((n) => n.id), [a.id]);
    assert.deepEqual(svc.list({ folder: '' }).map((n) => n.id), [b.id]);
    assert.equal(svc.list().find((n) => n.id === a.id).folder, 'Trabalho/Fluig');

    // mover nota
    await svc.moveNote(b.id, 'Trabalho');
    assert.equal(svc.get(b.id).folder, 'Trabalho');
    assert.ok(existsSync(path.join(dir, 'Trabalho', b.id + '.md')) && !existsSync(path.join(dir, b.id + '.md')));
    await assert.rejects(svc.moveNote(b.id, 'Nao/existe'), /não existe/);
    await assert.rejects(svc.moveNote('nope', ''), /não encontrada/);
    await svc.moveNote(b.id, '');
    assert.equal(svc.get(b.id).folder, '');
    // auto-save depois de mover continua no lugar novo
    await svc.save({ id: b.id, content: 'b3' });
    assert.ok(existsSync(path.join(dir, b.id + '.md')));

    // renomear e mover pasta atualizam as notas de dentro
    await svc.renameFolder('Trabalho', 'Work');
    assert.equal(svc.get(a.id).file, 'Work/Fluig/' + a.id + '.md');
    assert.deepEqual(svc.folders().map((f) => f.path), ['Work', 'Work/Fluig']);
    await svc.createFolder('Arquivo');
    await assert.rejects(svc.moveFolder('Work', 'Work/Fluig'), /dentro dela mesma/);
    await assert.rejects(svc.moveFolder('Work', 'Work'), /dentro dela mesma/);
    await svc.moveFolder('Work/Fluig', 'Arquivo');
    assert.equal(svc.get(a.id).file, 'Arquivo/Fluig/' + a.id + '.md');
    assert.deepEqual(svc.list({ folder: 'Arquivo/Fluig' }).map((n) => n.id), [a.id]);
    await assert.rejects(svc.renameFolder('Work', 'a/b'), /caracteres/);
    // salvar depois do rename grava no caminho novo, não recria o antigo
    await svc.save({ id: a.id, content: 'a2' });
    assert.ok(existsSync(path.join(dir, 'Arquivo', 'Fluig', a.id + '.md')) && !existsSync(path.join(dir, 'Work', 'Fluig')));

    // recarregar a pasta reconstrói tudo igual (inclusive pasta vazia)
    await svc.flush();
    const svc2 = createNotesService({ dir });
    await svc2.init();
    assert.deepEqual(svc2.folders().map((f) => [f.path, f.count]), [['Arquivo', 0], ['Arquivo/Fluig', 1], ['Work', 0]]);

    // excluir pasta manda as notas para .trash com a estrutura, e dá para desfazer
    const snap = await svc.removeFolder('Arquivo');
    assert.equal(snap.notes.length, 1);
    assert.deepEqual(snap.folders, ['Arquivo', 'Arquivo/Fluig']);
    assert.equal(svc.get(a.id), null);
    assert.ok(existsSync(path.join(dir, '.trash', 'Arquivo', 'Fluig', a.id + '.md')));
    assert.ok(!existsSync(path.join(dir, 'Arquivo')));
    await svc.restoreFolder(snap);
    assert.equal(svc.get(a.id).file, 'Arquivo/Fluig/' + a.id + '.md');
    assert.ok(svc.folders().some((f) => f.path === 'Arquivo/Fluig' && f.count === 1));
    assert.ok(events.includes('folders'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/* ─────────────── markdown (bundled with esbuild, as in the app) ─────────────── */
async function loadMarkdown() {
  const esbuild = await import('esbuild');
  const out = await esbuild.build({ entryPoints: ['src/notes/markdown.js'], bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'error' });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

test('markdown: code highlight, tasks, tables, wikilinks; raw HTML and js: links are neutralized', async () => {
  const { renderMarkdown } = await loadMarkdown();
  const md = '# T\n\n```sql\nSELECT 1\n```\n\n- [ ] a\n- [x] b\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n[[Existe]] [[Falta|texto]] <img src=x onerror=alert(1)> [x](javascript:alert(1)) [ok](https://a.com)';
  const { html, blocks } = renderMarkdown(md, { resolve: (t) => (t === 'Existe' ? 'id' : null) });
  assert.match(html, /<span class="tk-syn-keyword">SELECT<\/span>/);
  assert.deepEqual(blocks, ['SELECT 1']);
  assert.match(html, /data-task="0"(?! checked)/);
  assert.match(html, /data-task="1" checked/);
  assert.match(html, /<table>/);
  assert.match(html, /class="md-wikilink" data-note="Existe"/);
  assert.match(html, /class="md-wikilink is-missing" data-note="Falta"[^>]*>texto</);
  assert.ok(!/<img/.test(html) && html.includes('&lt;img'));
  assert.ok(!/javascript:/.test(html));
  assert.match(html, /<a href="https:\/\/a.com" target="_blank" rel="noreferrer">ok<\/a>/);
});

test('markdown: pasted images (.assets/) render as <img>; other local paths do not', async () => {
  const { renderMarkdown } = await loadMarkdown();
  const { html } = renderMarkdown('![print](.assets/2026-09-29-142100-ab12.png)\n\n![a](.assets/../x.png) ![b](C:/x.png) ![c](.assets/sub/x.png) ![d](https://a.com/x.png)');
  assert.equal((html.match(/<img/g) || []).length, 1);
  assert.match(html, /<img class="md-img" src="devkit-note:\/\/asset\/2026-09-29-142100-ab12\.png" alt="print" data-asset="2026-09-29-142100-ab12\.png"/);
  assert.match(html, /<a href="https:\/\/a.com\/x.png"[^>]*>🖼 d<\/a>/);
});

test('markdown: links to .assets/ become attachment chips; other local links stay plain text', async () => {
  const { renderMarkdown } = await loadMarkdown();
  const { html } = renderMarkdown('[Relatório.pdf](.assets/2026-09-29-142100-ab12.pdf) [x](.assets/../x.pdf) [y](C:/x.pdf)');
  assert.equal((html.match(/class="md-file"/g) || []).length, 1);
  assert.match(html, /<a class="md-file" href="#" data-asset="2026-09-29-142100-ab12\.pdf" data-kind="pdf" data-thumb="1"[^>]*>/);
  assert.match(html, /<span class="md-file__ext">PDF<\/span>/);
  assert.match(html, /<span class="md-file__name">Relatório\.pdf<\/span>/);
  const z = renderMarkdown('[a.zip](.assets/2026-09-29-142100-ab12.zip) [b.png](.assets/2026-09-29-142100-ab13.png)').html;
  assert.match(z, /data-kind="archive" title="[^"]*"><span class="md-file__thumb"><span class="md-file__ext">ZIP/); // sem miniatura: fica o selo colorido
  assert.ok(!/data-kind="archive"[^>]*data-thumb/.test(z));
  assert.match(z, /data-kind="image" title="[^"]*"><span class="md-file__thumb has-img" style="background-image:url\(devkit-note:\/\/asset\/2026-09-29-142100-ab13\.png\)"/);
  assert.ok(!/C:\/x\.pdf"/.test(html));
});

test('markdown: @date and !1..!3 become chips; lookalikes stay text', async () => {
  const { renderMarkdown } = await loadMarkdown();
  const { html } = renderMarkdown('- [ ] pagar @2020-01-05 !1 ok\n- [ ] email a@2020-01-05 e wow!1');
  assert.match(html, /<span class="md-due is-late" title="Prazo">📅 05\/01<\/span>/);
  assert.match(html, /<span class="md-pri is-p1" title="Prioridade alta \(!1\)">⚑ Alta<\/span>/);
  assert.equal((html.match(/md-due/g) || []).length, 1);
  assert.equal((html.match(/md-pri/g) || []).length, 1);
});

test('markdown: renderInline formats inline marks, flattens links, and neutralizes HTML', async () => {
  const { renderInline } = await loadMarkdown();
  assert.equal(renderInline('pagar **boleto** e *revisar* ~~isso~~ `x < y`'),
    'pagar <strong>boleto</strong> e <em>revisar</em> <del>isso</del> <code>x &lt; y</code>');
  const flat = renderInline('ver [[Nota A|a nota]] e [[Outra]] em [site](https://a.com) <img src=x onerror=alert(1)> ![alt](.assets/x.png)');
  assert.ok(!/<a |<img/.test(flat), 'nada clicável dentro do botão: ' + flat);
  assert.ok(flat.includes('a nota') && flat.includes('Outra') && flat.includes('site') && flat.includes('&lt;img'));
  assert.equal(renderInline(''), '');
});

test('priority: !1/!2/!3 get descriptive labels; no (or unknown) priority falls back to "Sem prioridade"', () => {
  const { priorityInfo } = require('../src/notes/priority.js');
  assert.deepEqual([1, 2, 3].map((p) => priorityInfo(p).label), ['Alta', 'Média', 'Baixa']);
  assert.deepEqual([1, 2, 3].map((p) => priorityInfo(p).level), [1, 2, 3]);
  for (const none of [null, undefined, 0, 4, 'x']) {
    assert.equal(priorityInfo(none).level, 0);
    assert.equal(priorityInfo(none).label, 'Sem prioridade');
  }
  assert.match(priorityInfo(null).title, /!1.*!2.*!3/);   // a dica ensina a sintaxe
});

test('markdown: toggleTask flips the n-th task, skipping code blocks', async () => {
  const { toggleTask } = await loadMarkdown();
  const md = '```\n- [ ] dentro do código\n```\n- [ ] a\n  - [x] b\n1. [ ] c';
  assert.equal(toggleTask(md, 0), md.replace('- [ ] a', '- [x] a'));
  assert.equal(toggleTask(md, 1), md.replace('- [x] b', '- [ ] b'));
  assert.equal(toggleTask(md, 2), md.replace('1. [ ] c', '1. [x] c'));
  assert.equal(toggleTask(md, 9), md);
});

/* ─────────────── snippets: variáveis e colagem ─────────────── */
const { createPaster, keysFor } = require('../electron/paste.js');
const NOW = new Date(2026, 8, 29, 14, 21); // 29/09/2026 14:21

test('expandSnippet: datas, clipboard e título; sem "\\n" final; desconhecida fica literal', () => {
  const vars = T.templateVars(NOW, { titulo: 'Meu', clipboard: 'tabela' });
  const r = T.expandSnippet('-- {{data}} {{HORA}} {{titulo}}\nSELECT * FROM {{clipboard}}  \n{{xyz}}', vars);
  assert.equal(r.text, '-- 29/09/2026 14:21 Meu\nSELECT * FROM tabela  \n{{xyz}}');
  assert.equal(r.back, 0);
});

test('expandSnippet: {{cursor}} sai do texto e back conta o que vem depois', () => {
  assert.deepEqual(T.expandSnippet('SELECT * FROM {{cursor}} WHERE 1=1', {}), { text: 'SELECT * FROM  WHERE 1=1', back: 10 });
  assert.deepEqual(T.expandSnippet('fn({{cursor}})', {}), { text: 'fn()', back: 1 });
  assert.deepEqual(T.expandSnippet('abc{{ cursor }}', {}), { text: 'abc', back: 0 });
  // segundo {{cursor}} é ignorado; a variável antes do cursor conta no texto expandido
  assert.deepEqual(T.expandSnippet('{{hoje}}|{{cursor}}x{{cursor}}y', T.templateVars(NOW)), { text: '2026-09-29|xy', back: 2 });
});

function fakePaster({ prev = 'antes', image = false, failKeys = false } = {}) {
  const log = [];
  let clip = prev;
  const clipboard = {
    readText: () => clip,
    writeText: (t) => { clip = t; log.push('write:' + t); },
    availableFormats: () => (image ? ['image/png'] : ['text/plain']),
    readImage: () => 'IMG',
    write: (o) => { log.push('image:' + o.image); },
  };
  const p = createPaster({
    clipboard, now: () => NOW, sleep: async () => {},
    hide: () => log.push('hide'),
    notify: (r) => log.push('notify:' + r.message),
    sendKeys: async (k) => { log.push('keys:' + k); if (failKeys) throw new Error('bloqueado'); },
  });
  return { p, log, clip: () => clip };
}

test('paste: grava expandido, esconde, simula Ctrl+V e ← até o cursor, restaura o clipboard', async () => {
  const f = fakePaster();
  const r = await f.p.paste({ code: 'a({{cursor}}) // {{clipboard}} {{data}}', title: 'T' });
  assert.deepEqual(r, { pasted: true });
  // depois do cursor: ") // antes 29/09/2026" = 21 caracteres
  assert.deepEqual(f.log, ['write:a() // antes 29/09/2026', 'hide', 'keys:^v{LEFT 21}', 'write:antes']);
  assert.equal(f.clip(), 'antes');
});

test('paste: sem cursor só Ctrl+V; clipboard de imagem volta como imagem', async () => {
  const f = fakePaster({ prev: '', image: true });
  await f.p.paste({ code: 'ok' });
  assert.deepEqual(f.log, ['write:ok', 'hide', 'keys:^v', 'image:IMG']);
});

test('paste: falha da simulação deixa copiado e avisa', async () => {
  const f = fakePaster({ failKeys: true });
  const r = await f.p.paste({ code: 'xyz' });
  assert.equal(r.pasted, false);
  assert.equal(f.clip(), 'xyz');
  assert.ok(f.log.some((l) => l.startsWith('notify:Snippet copiado')));
});

function fakeWin({ focusOk = true, keysFail = false, pasteFail = false, blocked = false, fg = '4242' } = {}) {
  const calls = [];
  return {
    calls,
    foreground: async () => { calls.push('fg'); return fg; },
    focus: async (h) => { calls.push('focus:' + h); return focusOk; },
    paste: async (n) => {
      calls.push('paste:' + n);
      if (blocked) throw Object.assign(new Error('BLOQUEADO: o Windows recusou as teclas'), { code: 'BLOCKED' });
      if (pasteFail) throw new Error('x');
    },
    keys: async (k) => { calls.push('keys:' + k); if (keysFail) throw new Error('x'); },
  };
}

test('paste: guarda a janela ativa ao abrir e devolve o foco a ela ANTES das teclas', async () => {
  const log = [];
  const win = fakeWin();
  const order = [];
  win.focus = async (h) => { order.push('focus:' + h); return true; };
  win.paste = async (n) => { order.push('paste:' + n); };
  const p = createPaster({
    clipboard: { readText: () => 'c', writeText: (t) => log.push('w:' + t) }, win, now: () => NOW, sleep: async () => {},
    hide: () => order.push('hide'), notify: () => {},
  });
  assert.equal(await p.capture(), '4242');
  await p.paste({ code: 'x{{cursor}}y' });
  assert.deepEqual(order, ['hide', 'focus:4242', 'paste:1']); // Ctrl+V + 1× ← num único envio
  // o alvo foi consumido: a próxima colagem (palette aberta por outro caminho) não força foco
  order.length = 0;
  await p.paste({ code: 'z' });
  assert.deepEqual(order, ['hide', 'paste:0']);
});

test('paste: Esc devolve o foco uma vez; forget descarta o alvo; focus que falha ainda tenta colar', async () => {
  const win = fakeWin();
  const mk = (w) => createPaster({ clipboard: { readText: () => '', writeText() {} }, win: w, sleep: async () => {}, hide() {}, notify() {} });
  const p = mk(win);
  await p.capture();
  assert.equal(await p.restoreFocus(), true);
  assert.equal(await p.restoreFocus(), false);
  await p.capture(); p.forget();
  assert.equal(await p.restoreFocus(), false);
  const bad = fakeWin({ focusOk: false });
  const q = mk(bad);
  await q.capture();
  assert.deepEqual(await q.paste({ code: 'a' }), { pasted: true });
  assert.deepEqual(bad.calls, ['fg', 'focus:4242', 'paste:0']);
});

test('restoreIfOrphaned: devolve o foco só se ninguém o pegou depois de a palette fechar', async () => {
  const mk = (w) => createPaster({ clipboard: { readText: () => '', writeText() {} }, win: w, sleep: async () => {}, hide() {}, notify() {} });
  // ninguém em primeiro plano (o Windows não devolveu o foco) → volta para a janela guardada
  const w0 = fakeWin(); const p0 = mk(w0);
  await p0.capture(); w0.calls.length = 0;
  w0.foreground = async () => { w0.calls.push('fg'); return null; };
  assert.equal(await p0.restoreIfOrphaned(['777']), true);
  assert.deepEqual(w0.calls, ['fg', 'focus:4242']);
  assert.equal(await p0.restoreIfOrphaned(['777']), false); // o alvo foi consumido
  // a própria palette (escondida) ainda consta como primeiro plano → também devolve
  const w1 = fakeWin(); const p1 = mk(w1);
  await p1.capture(); w1.calls.length = 0;
  w1.foreground = async () => { w1.calls.push('fg'); return '777'; };
  assert.equal(await p1.restoreIfOrphaned(['777']), true);
  assert.deepEqual(w1.calls, ['fg', 'focus:4242']);
  // outra janela pegou o foco (ferramenta do Devkit, navegador) → não rouba
  const w2 = fakeWin(); const p2 = mk(w2);
  await p2.capture(); w2.calls.length = 0;
  w2.foreground = async () => { w2.calls.push('fg'); return '9999'; };
  assert.equal(await p2.restoreIfOrphaned(['777']), false);
  assert.deepEqual(w2.calls, ['fg']);
  // o foco já voltou sozinho para a janela guardada → nada a fazer
  const w3 = fakeWin(); const p3 = mk(w3);
  await p3.capture(); w3.calls.length = 0;
  assert.equal(await p3.restoreIfOrphaned(['777']), true);
  assert.deepEqual(w3.calls, ['fg']);
  // sem janela guardada → nada
  assert.equal(await mk(fakeWin()).restoreIfOrphaned(['777']), false);
});

test('paste: cadeia de reserva — paste → keys do auxiliar → SendKeys avulso', async () => {
  const mk = (win, sent, notes = []) => createPaster({
    clipboard: { readText: () => '', writeText() {} }, win, sleep: async () => {}, hide() {}, notify: (r) => notes.push(r.message),
    sendKeys: async (k) => { sent.push(k); },
  });
  // paste falha (auxiliar com problema) → tenta o SendKeys do auxiliar, que funciona
  const w1 = fakeWin({ pasteFail: true }); const s1 = [];
  assert.deepEqual(await mk(w1, s1).paste({ code: 'a{{cursor}}b' }), { pasted: true });
  assert.deepEqual(w1.calls, ['paste:1', 'keys:^v{LEFT 1}']); assert.deepEqual(s1, []);
  // os dois do auxiliar falham → PowerShell avulso
  const w2 = fakeWin({ pasteFail: true, keysFail: true }); const s2 = [];
  assert.deepEqual(await mk(w2, s2).paste({ code: 'a' }), { pasted: true });
  assert.deepEqual(s2, ['^v']);
});

test('paste: Windows recusou as teclas (janela elevada) → fica copiado e avisa, sem reservas', async () => {
  const w = fakeWin({ blocked: true }); const sent = []; const notes = [];
  const p = createPaster({
    clipboard: { readText: () => 'antes', writeText() {} }, win: w, sleep: async () => {}, hide() {},
    notify: (r) => notes.push(r.message), sendKeys: async (k) => { sent.push(k); },
  });
  const r = await p.paste({ code: 'a' });
  assert.equal(r.pasted, false);
  assert.deepEqual(w.calls, ['paste:0']);   // nada de keys: seriam recusadas em silêncio
  assert.deepEqual(sent, []);
  assert.match(notes[0], /Snippet copiado/);
});

test('winfocus: protocolo por linhas, respostas em ordem, erro e falha de plataforma', async () => {
  const { createWinHelper } = require('../electron/winfocus.js');
  const { EventEmitter } = require('node:events');
  const written = [];
  const spawn = () => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
    p.kill = () => p.emit('exit');
    p.stdin = {
      write: (s) => {
        written.push(s.trim());
        const [cmd, arg] = s.trim().split(' ');
        setImmediate(() => p.stdout.emit('data', cmd === 'fg' ? 'ok 777\r\n' : cmd === 'focus' ? (arg === '1' ? 'err janela fechada\r\n' : 'ok 1\r\n') : 'ok\r\n'));
      },
    };
    setImmediate(() => p.stdout.emit('data', 'ready\r\n'));
    return p;
  };
  const h = createWinHelper({ spawn, platform: 'win32' });
  assert.equal(await h.foreground(), '777');
  assert.equal(await h.focus('777'), true);
  assert.equal(await h.focus('1'), false);          // janela fechada
  assert.equal(await h.focus('abc'), false);        // handle inválido nem chega ao processo
  await h.keys('^v');
  await h.paste(12);
  await assert.rejects(() => h.paste(-1), /inválida/);     // validado em JS: nem chega ao processo
  await assert.rejects(() => h.paste(2001), /inválida/);
  await assert.rejects(() => h.paste('abc'), /inválida/);
  assert.deepEqual(written, ['fg', 'focus 777', 'focus 1', 'keys ^v', 'paste 12']);
  h.dispose();
  const off = createWinHelper({ spawn, platform: 'linux' });
  assert.equal(await off.foreground(), null);
  await assert.rejects(() => off.keys('^v'), /Windows/);
});

test('paste: snippet vazio é recusado antes de mexer no clipboard; keysFor limita ←', async () => {
  const f = fakePaster();
  await assert.rejects(() => f.p.paste({ code: '{{cursor}}' }), /vazio/);
  assert.deepEqual(f.log, []);
  assert.equal(keysFor(5000), '^v{LEFT 2000}');
  assert.equal(keysFor(0), '^v');
});

/* ─────────────── importar .md ─────────────── */
const { fromMarkdown, isMarkdownFile } = require('../src/notes/importmd.js');

test('fromMarkdown: H1 vira título e sai do corpo', () => {
  const r = fromMarkdown('# Guia SQL\n\ntexto #sql\n', 'x.md');
  assert.equal(r.title, 'Guia SQL');
  assert.equal(r.content, 'texto #sql\n');
});

test('fromMarkdown: front matter fornece título/tags e ignora id', () => {
  const r = fromMarkdown('---\nid: abc\ntitle: "Meu"\ntags: ["a","b"]\ntype: snippet\n---\n# Outro\ncorpo', 'x.md');
  assert.equal(r.title, 'Meu');
  assert.deepEqual(r.tags, ['a', 'b']);
  assert.equal(r.type, 'snippet');
  assert.equal(r.content, '# Outro\ncorpo');
  assert.equal(r.id, undefined);
});

test('fromMarkdown: sem H1 usa o nome do arquivo; colagem sem nome fica sem título', () => {
  assert.equal(fromMarkdown('só texto', 'C:\\docs\\meu-guia.md').title, 'meu-guia');
  assert.equal(fromMarkdown('só texto').title, '');
});

test('fromMarkdown: CRLF e BOM', () => {
  const r = fromMarkdown('\uFEFF# T\r\n\r\ncorpo\r\n');
  assert.equal(r.title, 'T');
  assert.equal(r.content, 'corpo\n');
});

test('isMarkdownFile: extensão e tamanho', () => {
  assert.ok(isMarkdownFile({ name: 'a.md', size: 10 }));
  assert.ok(isMarkdownFile({ name: 'A.MARKDOWN', size: 10 }));
  assert.ok(!isMarkdownFile({ name: 'a.png', size: 10 }));
  assert.ok(!isMarkdownFile({ name: 'a.md', size: 3 * 1024 * 1024 }));
});

test('sideWidth (bandeja lateral): respeita mínimo, máximo e o espaço disponível', () => {
  const { sideWidth, SIDE_COLLAPSED, SIDE_SNAP, SIDE_MIN, SIDE_MAX, SIDE_DEFAULT } = require('../src/notes/panel.js');
  assert.equal(sideWidth(100), SIDE_COLLAPSED);
  assert.equal(sideWidth(0), SIDE_COLLAPSED);
  assert.equal(sideWidth(SIDE_SNAP - 1), SIDE_COLLAPSED);
  assert.equal(sideWidth(SIDE_SNAP), SIDE_MIN);
  assert.equal(sideWidth(5000), SIDE_MAX);
  assert.equal(sideWidth(400.4), 400);
  assert.equal(sideWidth(600, 500), 500);
  assert.equal(sideWidth(600, 100), SIDE_MIN);
  assert.equal(sideWidth(undefined), SIDE_DEFAULT);
});

/* ─── Alt+↑/↓ e Ctrl+P ─── */

test('edit: moveLines moves the cursor line or the whole selection, keeps the selection, null at the edges', () => {
  const { moveLines: mv } = E;
  const v = 'a\nbb\nccc\nd';
  // sem seleção: só a linha do cursor
  assert.deepEqual(mv(v, 3, 3, 1), { value: 'a\nccc\nbb\nd', start: 7, end: 7 });
  assert.deepEqual(mv(v, 3, 3, -1), { value: 'bb\na\nccc\nd', start: 1, end: 1 });
  // seleção de várias linhas: o bloco inteiro troca com a vizinha
  assert.deepEqual(mv(v, 2, 6, 1), { value: 'a\nd\nbb\nccc', start: 4, end: 8 });
  assert.deepEqual(mv(v, 2, 6, -1), { value: 'bb\nccc\na\nd', start: 0, end: 4 });
  // bordas
  assert.equal(mv(v, 0, 0, -1), null);
  assert.equal(mv(v, v.length, v.length, 1), null);
  // última linha sem "\n" final sobe
  assert.equal(mv('x\ny', 3, 3, -1).value, 'y\nx');
  // seleção que termina no início de uma linha não leva essa linha
  assert.equal(mv('a\nb\nc', 0, 2, 1).value, 'b\na\nc');
});

test('tabs: every opened note gets a tab (no duplicates), close picks the right neighbour, sanitize drops dead ids', () => {
  const { openTab, closeTab, closeMany, cycle, sanitize } = require('../src/notes/tabs.js');
  let t = openTab([], 'a');
  t = openTab(t, 'b');
  t = openTab(t, 'c');
  assert.deepEqual(t.map((x) => x.id), ['a', 'b', 'c']);
  assert.equal(openTab(t, 'b'), t); // já aberta: nada muda
  assert.deepEqual(closeTab(t, 'b', 'b'), { tabs: [t[0], t[2]], next: 'c' });
  assert.equal(closeTab(t, 'c', 'c').next, 'b');
  assert.equal(closeTab(t, 'a', 'c').next, 'c'); // fechar outra não troca a ativa
  assert.deepEqual(closeTab([{ id: 'x' }], 'x', 'x'), { tabs: [], next: null });
  assert.deepEqual(closeMany(t, 'b', 'others').map((x) => x.id), ['b']);
  assert.deepEqual(closeMany(t, 'b', 'right').map((x) => x.id), ['a', 'b']);
  assert.equal(cycle(t, 'c', 1), 'a');
  assert.equal(cycle(t, 'a', -1), 'c');
  assert.equal(cycle([], 'x', 1), null);
  assert.deepEqual(sanitize([{ id: 'a' }, { id: 'a' }, { id: 'z' }, null, { id: 3 }], (id) => id !== 'z'), [{ id: 'a' }]);
  assert.deepEqual(sanitize('lixo', () => true), []);
  let big = [];
  for (let i = 0; i < 25; i++) big = openTab(big, 'n' + i);
  assert.equal(big.length, 20);
  assert.equal(big[0].id, 'n5'); // estourou: sai a mais antiga
  assert.equal(big[19].id, 'n24');
});

test('quickopen: empty query lists recents first; query matches title (accent-insensitive), folder and tags', () => {
  const { rankNotes } = require('../src/notes/quickopen.js');
  const rows = [
    { id: '1', title: 'Reunião semanal', folder: 'Trabalho', tags: [], updated: 1 },
    { id: '2', title: 'Receitas', folder: 'Casa/Cozinha', tags: ['comida'], updated: 3 },
    { id: '3', title: 'Ideias', folder: '', tags: [], updated: 2 },
  ];
  assert.deepEqual(rankNotes(rows, '', { recentIds: ['1'] }).map((r) => r.note.id), ['1', '2', '3']);
  const q = rankNotes(rows, 'reuniao');
  assert.deepEqual(q.map((r) => r.note.id), ['1']);
  assert.ok(q[0].idx.length > 0);
  assert.deepEqual(rankNotes(rows, 'cozinha').map((r) => r.note.id), ['2']);
  assert.deepEqual(rankNotes(rows, 'comida').map((r) => r.note.id), ['2']);
  assert.deepEqual(rankNotes(rows, 'rec cozinha').map((r) => r.note.id), ['2']);
  assert.deepEqual(rankNotes(rows, 'zzz'), []);
});

test('quickopen history: last picked first, no repeats, capped, tolerant to bad storage', () => {
  const { loadHistory, pushHistory, mergeRecents } = require('../src/notes/quickopenHistory.js');
  const mem = new Map();
  const st = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, v) };
  assert.deepEqual(loadHistory(st), []);
  pushHistory('a', st); pushHistory('b', st);
  assert.deepEqual(pushHistory('a', st), ['a', 'b']);
  assert.deepEqual(loadHistory(st), ['a', 'b']);
  for (let i = 0; i < 40; i++) pushHistory('n' + i, st);
  assert.equal(loadHistory(st).length, 30);
  assert.equal(loadHistory(st)[0], 'n39');
  assert.deepEqual(mergeRecents(['b', 'a'], ['a', 'c']), ['b', 'a', 'c']);
  assert.deepEqual(loadHistory({ getItem: () => '{lixo' }), []);
  assert.deepEqual(loadHistory(null), []);
});

test('service: tasksDoneBetween acha o que foi marcado no intervalo pelo histórico', async () => {
  const dir = tmp();
  try {
    const svc = createNotesService({ dir, historyGapMs: 0 });
    await svc.init();
    const since = Date.now() - 60 * 1000;
    const n = await svc.create({ title: 'Dia', content: '- [ ] enviar relatório\n- [x] já estava feita\n- [ ] continua aberta' });
    await new Promise((r) => setTimeout(r, 5));
    await svc.save({ id: n.id, content: '- [x] enviar relatório\n- [x] já estava feita\n- [ ] continua aberta\n- [x] nasceu feita' });
    const done = await svc.tasksDoneBetween(since, Date.now() + 60 * 1000);
    assert.deepEqual(done.map((t) => t.text).sort(), ['enviar relatório', 'nasceu feita']);
    assert.equal(done[0].noteId, n.id);
    // Intervalo no futuro: nada. Nota sem edição guardada no intervalo: fora.
    assert.deepEqual(await svc.tasksDoneBetween(Date.now() + 60 * 1000, Date.now() + 120 * 1000), []);
    const quieta = await svc.create({ title: 'Quieta', content: '- [x] velha' });
    assert.ok(quieta.id);
    assert.ok(!(await svc.tasksDoneBetween(since, Date.now() + 60 * 1000)).some((t) => t.text === 'velha'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
