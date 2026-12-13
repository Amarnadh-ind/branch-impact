#!/usr/bin/env node
// Branch Impact prototype: links frontend HTTP calls to Express routes, through wrapper functions.
// usage: node impact.js <frontendDir> <backendDir> [--base <gitRef>] [--json]
'use strict';
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const { parse } = require('@babel/parser');
const VERBS = { get: 'GET', post: 'POST', put: 'PUT', patch: 'PATCH', delete: 'DELETE', del: 'DELETE' };
const SKIP = /node_modules|(^|\/)(dist|build|coverage|e2e|tests?|__tests__)(\/|$)|\.(spec|test)\.|\.d\.ts$/;

function files(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap(e => {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.name.startsWith('.') || SKIP.test(r)) return [];
    return e.isDirectory() ? files(dir, r) : /\.(js|jsx|ts|tsx)$/.test(e.name) ? [r] : [];
  });
}
const ast = src => parse(src, { sourceType: 'unambiguous', errorRecovery: true, plugins: ['typescript', 'jsx', 'decorators-legacy'] });
function walk(node, fn, ctx = {}) {
  if (!node || typeof node.type !== 'string') return;
  const next = fn(node, ctx) || ctx;
  for (const k in node) {
    const v = node[k];
    if (Array.isArray(v)) v.forEach(c => walk(c, fn, next));
    else if (v && typeof v.type === 'string') walk(v, fn, next);
  }
}
const nameOf = n => !n ? null : n.type === 'Identifier' ? n.name : n.type === 'ThisExpression' ? 'this'
  : n.type === 'MemberExpression' && !n.computed ? `${nameOf(n.object)}.${n.property.name}` : null;
const isFn = n => n && /Function|ObjectMethod|ClassMethod/.test(n.type);

// ---- symbolic strings: evaluate an expression to every string it can be; {} = unknown value ----
function evaluate(n, env, consts, depth = 0) {
  if (!n || depth > 8) return ['{}'];
  const ev = x => evaluate(x, env, consts, depth + 1);
  const cross = (a, b) => a.flatMap(x => b.map(y => x + y)).slice(0, 12);
  switch (n.type) {
    case 'StringLiteral': return [n.value];
    case 'TemplateLiteral':
      return n.quasis.reduce((acc, q, i) => cross(cross(acc, [q.value.cooked]), i < n.expressions.length ? ev(n.expressions[i]) : ['']), ['']);
    case 'BinaryExpression': return n.operator === '+' ? cross(ev(n.left), ev(n.right)) : ['{}'];
    case 'ConditionalExpression': {
      const t = n.test.type === 'Identifier' && env[n.test.name];
      if (t) return ev(t.length === 1 && t[0] === '' ? n.alternate : n.consequent);
      return [...ev(n.consequent), ...ev(n.alternate)];
    }
    case 'Identifier': return env[n.name] || (consts[n.name] ? evaluate(consts[n.name], env, consts, depth + 1) : ['{}']);
    case 'TSAsExpression': case 'TSNonNullExpression': return ev(n.expression);
    default: return ['{}'];
  }
}

const stem = p => p.replace(/\.(js|jsx|ts|tsx)$/, '').replace(/\/index$/, '');
// local name -> module file (relative imports, require(), and "@/..." aliases)
function importsOf(tree, file) {
  const map = {};
  const to = spec => spec.startsWith('.') ? stem(path.posix.join(path.posix.dirname(file), spec)) : spec.startsWith('@/') ? stem(spec.slice(2)) : null;
  walk(tree, n => {
    if (n.type === 'ImportDeclaration') n.specifiers.forEach(s => { map[s.local.name] = to(n.source.value); });
    if (n.type === 'VariableDeclarator' && n.init && n.init.type === 'CallExpression' && n.init.callee.name === 'require' && n.id.type === 'Identifier') map[n.id.name] = to(String(n.init.arguments[0].value));
  });
  return map;
}

function frontendCalls(dir) {
  const consts = {}, fns = new Map(), sites = [], imports = {}, clients = {};
  for (const file of files(dir)) {
    const tree = ast(fs.readFileSync(path.join(dir, file), 'utf8'));
    imports[file] = importsOf(tree, file);
    walk(tree, (n, ctx) => {
      if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.init && n.init.type === 'CallExpression' && nameOf(n.init.callee) === 'axios.create') {
        const o = n.init.arguments[0];
        const b = o && o.properties && o.properties.find(p => p.key && p.key.name === 'baseURL');
        clients[n.id.name] = b ? b.value : { type: 'StringLiteral', value: '' };
      }
      if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier') {
        if (n.init && /StringLiteral|TemplateLiteral/.test(n.init.type)) (ctx.fn ? ctx.fn.locals : consts)[n.id.name] = n.init;
        else if (ctx.fn && n.init) ctx.fn.locals[n.id.name] = n.init;
        if (n.init && n.init.type === 'ObjectExpression') return { ...ctx, obj: n.id.name };
        if (isFn(n.init)) return { ...ctx, pending: n.id.name };
      }
      if (n.type === 'ClassDeclaration' && n.id) return { ...ctx, obj: 'this' };
      if (n.type === 'ObjectProperty' && isFn(n.value) && ctx.obj) return { ...ctx, pending: `${ctx.obj}.${n.key.name}` };
      if (isFn(n)) {
        const name = ctx.pending || (n.key && ctx.obj ? `${ctx.obj}.${n.key.name}` : n.id && n.id.name);
        if (!name) return ctx;
        const params = n.params.map(p => p.type === 'AssignmentPattern' ? { name: p.left.name, def: p.right } : { name: p.name || (p.parameter && p.parameter.name) });
        const fn = { name, params, locals: {}, id: `${file}::${name}` };
        fns.set(`${stem(file)}::${name}`, fn);
        return { ...ctx, fn, pending: null };
      }
      if (n.type === 'CallExpression') {
        let callee = nameOf(n.callee);
        if (!callee && n.callee.type === 'MemberExpression') callee = `?.${n.callee.property.name}`;
        if (callee) sites.push({ callee, args: n.arguments, fn: ctx.fn, obj: ctx.obj, file, line: n.loc.start.line, col: n.loc.start.column });
      }
    });
  }
  // A "sink" turns arguments into an HTTP request.
  const sink = s => {
    if (s.callee === 'fetch') {
      const m = s.args[1] && s.args[1].type === 'ObjectExpression' && s.args[1].properties.find(p => p.key && p.key.name === 'method');
      const opt = s.args[1] && s.args[1].type === 'Identifier' && s.fn && s.fn.locals[s.args[1].name];
      const om = m || (opt && opt.properties && opt.properties.find(p => p.key && p.key.name === 'method'));
      return { method: om ? (om.shorthand ? om.key : om.value) : { type: 'StringLiteral', value: 'GET' }, url: s.args[0] };
    }
    const [obj, verb] = [s.callee.slice(0, s.callee.lastIndexOf('.')), s.callee.slice(s.callee.lastIndexOf('.') + 1)];
    if (VERBS[verb] && /(^|\.)(superagent|axios|http|httpClient|\$http)$/.test(obj)) return { method: { type: 'StringLiteral', value: VERBS[verb] }, url: s.args[0] };
    if (VERBS[verb] && clients[obj]) {
      const base = clients[obj];
      return { method: { type: 'StringLiteral', value: VERBS[verb] }, url: s.args[0] && { type: 'BinaryExpression', operator: '+', left: base, right: s.args[0] } };
    }
    return null;
  };
  const resolve = s => {
    const here = `${stem(s.file)}::`;
    const names = [s.callee, s.callee.startsWith('this.') ? `${s.obj}.${s.callee.slice(5)}` : s.callee];
    for (const n of names) {
      if (fns.has(here + n)) return fns.get(here + n);
      const from = imports[s.file][n.split('.')[0]];
      if (from && fns.has(`${from}::${n}`)) return fns.get(`${from}::${n}`);
    }
    return null;
  };
  // Expand a call into concrete requests, following wrappers inward.
  const expand = (s, env, seen) => {
    const locals = s.fn ? s.fn.locals : {};
    const scope = { ...consts, ...locals };
    const k = sink(s);
    if (k) return evaluate(k.method, env, scope).flatMap(m => evaluate(k.url, env, scope).map(u => ({ method: m.toUpperCase(), url: u })));
    const f = resolve(s);
    if (!f || seen.has(f.id)) return [];
    const inner = {};
    f.params.forEach((p, i) => { inner[p.name] = s.args[i] ? evaluate(s.args[i], env, scope) : p.def ? evaluate(p.def, {}, consts) : ['{}']; });
    return sites.filter(x => x.fn === f).flatMap(x => expand(x, inner, new Set([...seen, f.id])));
  };
  const reaches = new Set();
  for (let changed = true; changed;) {
    changed = false;
    for (const s of sites) if (s.fn && !reaches.has(s.fn) && (sink(s) || reaches.has(resolve(s)))) { reaches.add(s.fn); changed = true; }
  }
  // A call that only forwards its wrapper's parameters is reported at the caller, where the path is written.
  const forwards = s => {
    if (!s.fn || !sites.some(x => resolve(x) === s.fn)) return false;
    let ownText = false;
    const look = (node, d = 0) => walk(node, x => {
      const text = x.type === 'StringLiteral' ? x.value : x.type === 'TemplateElement' ? x.value.cooked : '';
      if (/[a-z]/i.test(text) && !/^(GET|POST|PUT|PATCH|DELETE)$/.test(text)) ownText = true;
      if (x.type === 'Identifier' && s.fn.locals[x.name] && d < 3) look(s.fn.locals[x.name], d + 1);
    });
    const k = sink(s);
    (k ? [k.url] : s.args).forEach(a => look(a));
    return !ownText;
  };
  const out = [], unresolved = [];
  for (const s of sites) {
    if (!(sink(s) || reaches.has(resolve(s))) || forwards(s)) continue;
    for (const r of expand(s, {}, new Set())) {
      const p = r.url.replace(/^\{\}(?=\/)/, '').replace(/^https?:\/\/[^/]+/, '').split('?')[0];
      const clean = '/' + p.split('/').filter(Boolean).join('/');
      // e.g. '/api' + url inside a wrapper: the path is written by its callers, which are reported instead
      if (s.fn && sites.some(x => resolve(x) === s.fn) && /[^/]\{\}$/.test(clean)) continue;
      if (clean === '/' || /^(\/\{\})+$/.test(clean)) unresolved.push({ file: s.file, line: s.line });
      else out.push({ method: r.method, path: clean, file: s.file, line: s.line });
    }
  }
  const uniq = [...new Map(out.map(c => [`${c.method} ${c.path} ${c.file}:${c.line}`, c])).values()];
  return { calls: uniq, unresolved };
}

// ---- Express routes, including router mount prefixes ----
function backendRoutes(read, list) {
  const routes = [], mounts = [];
  for (const file of list) {
    const tree = ast(read(file));
    const imports = importsOf(tree, file);
    const groups = {};
    walk(tree, (n, ctx) => {
      if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier') return { ...ctx, v: n.id.name };
      if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression') return;
      const verb = n.callee.property.name, owner = nameOf(n.callee.object), a = n.arguments[0];
      if (VERBS[verb] && /^(router|app|api)$/i.test(owner || '') && a && a.type === 'StringLiteral' && n.arguments.length > 1)
        routes.push({ method: VERBS[verb], path: a.value, file, line: n.loc.start.line });
      if (VERBS[verb]) {
        let inner = n.callee.object;
        while (inner && inner.type === 'CallExpression' && inner.callee.property && inner.callee.property.name !== 'route') inner = inner.callee.object;
        const p = inner && inner.type === 'CallExpression' && inner.callee.property && inner.callee.property.name === 'route' && inner.arguments[0];
        if (p && p.type === 'StringLiteral') routes.push({ method: VERBS[verb], path: p.value, file, line: n.callee.property.loc.start.line });
      }
      if (verb === 'use') {
        const prefix = a && a.type === 'StringLiteral' ? a.value : '';
        if (prefix) n.arguments.filter(x => x.type === 'CallExpression' && x.callee.name === 'require').forEach(x => {
          mounts.push({ prefix, from: file, targets: [stem(path.posix.join(path.posix.dirname(file), x.arguments[0].value))] });
        });
        n.arguments.filter(x => x.type === 'Identifier').forEach(x => {
          if (prefix) mounts.push({ prefix, from: file, child: x.name, imports });
          else if (ctx.v) (groups[ctx.v] = groups[ctx.v] || []).push(imports[x.name]);
        });
      }
    });
    mounts.filter(m => m.from === file).forEach(m => { m.targets = m.targets || groups[m.child] || [m.imports[m.child]]; });
  }
  for (const r of routes) {
    const m = mounts.find(m => m.targets.some(t => t && stem(r.file) === t));
    r.full = ((m ? m.prefix : '') + r.path).replace(/\/+/g, '/').replace(/\/$/, '') || '/';
    r.prefix = m ? m.prefix : '';
  }
  return routes;
}

function match(call, routes) {
  const c = call.path.split('/');
  const fit = (p) => {
    const r = p.split('/');
    if (r.length !== c.length) return -1;
    let score = 0;
    for (let i = 0; i < r.length; i++) {
      if (r[i].startsWith(':')) continue;
      if (r[i] !== c[i]) return -1;
      score++;
    }
    return score;
  };
  for (const [key, confidence] of [['full', 'exact path'], ['path', 'base path assumed']]) {
    const hits = routes.filter(r => r.method === call.method).map(r => ({ r, s: fit(r[key]) })).filter(x => x.s >= (key === 'path' ? 1 : 0)).sort((a, b) => b.s - a.s);
    if (hits.length) return { route: hits[0].r, confidence };
  }
  return null;
}

const [front, back] = process.argv.slice(2);
if (!front || !back) { console.error('usage: node impact.js <frontendDir> <backendDir> [--base <gitRef>] [--json]'); process.exit(2); }
const flag = n => process.argv.indexOf(n) > 0;
const base = flag('--base') ? process.argv[process.argv.indexOf('--base') + 1] : null;
const server = f => !/(^|\/)(client|frontend)\//.test(f);
const list = files(back).filter(server);
const now = backendRoutes(f => fs.readFileSync(path.join(back, f), 'utf8'), list);
let before = now;
if (base) {
  const git = (...a) => execFileSync('git', ['-C', back, ...a], { encoding: 'utf8' });
  const old = git('ls-tree', '-r', '--name-only', base).split('\n').filter(f => /\.(js|ts)x?$/.test(f) && !SKIP.test(f) && server(f));
  before = backendRoutes(f => git('show', `${base}:./${f}`), old);
}
const { calls, unresolved } = frontendCalls(front);
const links = calls.map(c => ({ ...c, link: match(c, before) }));
const id = r => `${r.method} ${r.full.replace(/:\w+/g, ':p')}`;
const alive = new Set(now.map(id));
const breaks = base ? links.filter(l => l.link && !alive.has(id(l.link.route))) : [];
if (flag('--json')) console.log(JSON.stringify({ routes: before, links, breaks, unresolved }));
else {
  const linked = links.filter(l => l.link);
  console.log(`${linked.length} frontend calls linked to ${new Set(linked.map(l => id(l.link.route))).size} of ${before.length} backend routes`);
  for (const l of linked) console.log(`  ${l.method.padEnd(6)} ${l.path.padEnd(32)} ${l.file}:${l.line} -> ${l.link.route.file}:${l.link.route.line}  [${l.link.confidence}]`);
  const loose = links.filter(l => !l.link);
  if (loose.length) console.log(`No matching route (check by hand):\n` + loose.map(l => `  ${l.method} ${l.path} ${l.file}:${l.line}`).join('\n'));
  if (unresolved.length) console.log(`UNKNOWN, path could not be read:\n` + unresolved.map(u => `  ${u.file}:${u.line}`).join('\n'));
  if (base) console.log(breaks.length ? `\nBREAKS compared with ${base} (${breaks.length}):\n` + breaks.map(l => `  ${l.method} ${l.link.route.full}  called at ${l.file}:${l.line}`).join('\n') : `\nNo removed or renamed route with a known caller (compared with ${base}).`);
}
