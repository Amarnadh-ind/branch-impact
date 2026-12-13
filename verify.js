// Re-runs the benchmark: clones the test apps at pinned commits, then checks links and a route rename.
const { execFileSync } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8' });
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-'));
const get = (name, commit) => {
  const dir = path.join(work, name);
  run('git', ['clone', '-q', `https://github.com/gothinkster/${name}`, dir]);
  run('git', ['checkout', '-q', commit], dir);
  return dir;
};
const back = get('node-express-realworld-example-app', '30b68e1');
const fronts = { React: ['react-redux-realworld-example-app', 'ee72eba'], Vue: ['vue-realworld-example-app', 'd461064'], Angular: ['angular-realworld-example-app', 'a7a19c5'] };
const key = JSON.parse(fs.readFileSync(path.join(__dirname, 'answer-key.json')));
const norm = p => p.replace(/:\w+|\{\}/g, '*');
const dirs = Object.fromEntries(Object.entries(fronts).map(([k, v]) => [k, get(...v)]));
const scan = (front, extra = []) => JSON.parse(run('node', [path.join(__dirname, 'impact.js'), path.join(front, 'src'), path.join(back, 'src'), '--json', ...extra]));
let ok = true;
const check = (label, got, want) => { const pass = got === want; ok = ok && pass; console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}: ${got} of ${want}`); };
for (const [name, dir] of Object.entries(dirs)) {
  const found = new Set(scan(dir).links.filter(l => l.link).map(l => `${l.method} ${norm(l.link.route.full)}`));
  check(`${name} endpoints linked`, key.filter(([m, p]) => found.has(`${m} ${norm(p)}`)).length, key.length);
}
const react = scan(dirs.React).links;
check('React call sites at the exact line', key.filter(([m, p, line]) => react.some(l => l.line === line && l.link && `${l.method} ${norm(l.link.route.full)}` === `${m} ${norm(p)}`)).length, key.length);
for (const [name, dir] of Object.entries(dirs)) check(`${name} unchanged backend, false breaks`, scan(dir, ['--base', 'HEAD']).breaks.length, 0);
const file = path.join(back, 'src/app/routes/article/article.controller.ts');
fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split("'/articles/:slug/favorite'").join("'/articles/:slug/like'"));
for (const [name, dir] of Object.entries(dirs)) {
  const b = scan(dir, ['--base', 'HEAD']).breaks;
  check(`${name} broken endpoints after renaming favorite`, new Set(b.map(x => x.method)).size, 2);
  console.log(b.map(x => `        ${x.method} called at ${x.file}:${x.line}`).join('\n'));
}

// Apps the first version was NOT written against. Expected = distinct backend endpoints the frontend calls, counted by hand.
const others = [
  { name: 'ProShop (first version linked 1)', repo: 'bradtraversy/proshop_mern', commit: '1d20b5b', front: 'frontend/src', back: 'backend', want: 23,
    file: 'backend/routes/orderRoutes.js', from: "'/:id/pay'", to: "'/:id/paid'" },
  { name: 'DevConnector (first version linked 0)', repo: 'bradtraversy/devconnector_2.0', commit: '0da5372', front: 'client/src', back: '.', want: 21,
    file: 'routes/api/posts.js', from: "'/like/:id'", to: "'/love/:id'" },
  { name: 'Memories (unseen when run)', repo: 'adrianhajdin/project_mern_memories', commit: '9c2c416', front: 'client/src', back: 'server', want: 5,
    file: 'server/routes/posts.js', from: "'/:id/likePost'", to: "'/:id/like'" },
];
for (const o of others) {
  const dir = path.join(work, o.repo.split('/')[1]);
  run('git', ['clone', '-q', `https://github.com/${o.repo}`, dir]);
  run('git', ['checkout', '-q', o.commit], dir);
  const go = extra => JSON.parse(run('node', [path.join(__dirname, 'impact.js'), path.join(dir, o.front), path.join(dir, o.back), '--json', ...extra]));
  check(`${o.name} endpoints linked`, new Set(go([]).links.filter(l => l.link).map(l => `${l.method} ${l.link.route.full}`)).size, o.want);
  const f = path.join(dir, o.file);
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').split(o.from).join(o.to));
  const b = go(['--base', 'HEAD']).breaks;
  check(`${o.name} broken endpoints after a rename`, new Set(b.map(x => x.link.route.full)).size, 1);
  console.log(b.map(x => `        ${x.method} called at ${x.file}:${x.line}`).join('\n'));
}
fs.rmSync(work, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
