// Regression tests for skills/swarm/scripts/swarm.mjs. Each test drives the real CLI (and, where
// needed, the real UI server and monitor) against a throwaway SWARM_ROOT. Run: node --test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'swarm', 'scripts', 'swarm.mjs');
const roots = [];
const servers = [];
after(() => {
  for (const pid of servers) {
    try {
      process.kill(pid);
    } catch {}
  }
  if (!process.env.KEEP_SWARM_TEST) for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

function newRoot() {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-test-'));
  roots.push(r);
  return r;
}
// /swarm runs only in Claude Code, so the tests set its marker themselves rather than inherit it (CI has none),
// and clear Paseo's so the start output is the same everywhere.
const HARNESS = { CLAUDECODE: '1', PASEO_AGENT_ID: '' };
function run(root, args, { input, cwd, env } = {}) {
  try {
    const out = execFileSync(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, ...HARNESS, ...env, SWARM_ROOT: root }, input: input ?? '', encoding: 'utf8' });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status, out: `${e.stdout}${e.stderr}` };
  }
}
function runAsync(root, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: { ...process.env, ...HARNESS, SWARM_ROOT: root } }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout + stderr }));
  });
}
function start(root, extra = [], env = {}) {
  const r = run(root, ['start', '--title', 'test', ...extra], { env });
  assert.equal(r.code, 0, r.out);
  const server = JSON.parse(fs.readFileSync(path.join(root, 'server.json'), 'utf8'));
  servers.push(server.pid);
  const id = r.out.match(/Swarm (\S+) started/)[1];
  const as = (name) => (args, opts) => run(root, ['--swarm', id, '--as', name, ...args], opts);
  const board = () => fs.readFileSync(path.join(root, id, 'board.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { id, server, as, board, dir: path.join(root, id) };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
function pagePost(server, id, text) {
  return new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: server.port, agent: false, method: 'POST', path: `/api/post?swarm=${id}`, headers: { 'Content-Type': 'application/json', 'X-Swarm-Token': server.token } }, (r) => {
      let b = '';
      r.on('data', (c) => (b += c));
      r.on('end', () => resolve(JSON.parse(b)));
    });
    q.on('error', reject);
    q.end(JSON.stringify({ text }));
  });
}
function get(port, url, { host = `127.0.0.1:${port}`, token = S.server.token } = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: url, agent: false, headers: { Host: host, ...(token ? { 'X-Swarm-Token': token } : {}) } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

// One shared swarm for the CLI tests; each test uses its own member names.
const root = newRoot();
const S = start(root);
const C = S.as('coordinator');
const add = (name, brief = `brief for ${name}`, extra = []) => C(['add', '--name', name, '--brief', brief, ...extra]);

test('a burst of adds all succeed and each brief wakes only its new member', () => {
  for (const n of ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7']) {
    const r = add(n, `hand off to @a1 when done`);
    assert.equal(r.code, 0, r.out);
  }
  const briefs = S.board().filter((x) => x.kind === 'brief' && /^@a[2-7] /.test(x.text));
  assert.equal(briefs.length, 6);
  for (const b of briefs) assert.deepEqual(b.to, [b.text.slice(1, 3)]);
  const members = JSON.parse(fs.readFileSync(path.join(S.dir, 'members.json'), 'utf8')).members;
  assert.ok(members.a7.brief_seq > 0);
});

test('roles are validated', () => {
  assert.notEqual(add('r1', 'x', ['--role', 'coordinator']).code, 0);
  assert.notEqual(add('r2', 'x', ['--role', 'reviewer']).code, 0);
  assert.equal(add('r3', 'x', ['--role', 'verifier']).code, 0);
});

test('read --by does not mark a hidden mention as read', () => {
  add('b');
  add('c');
  add('d');
  S.as('b')(['join']);
  S.as('c')(['post', '@b please check X']);
  S.as('d')(['post', 'unrelated']);
  S.as('b')(['read', '--by', 'd']);
  const w = S.as('b')(['wait', '--timeout', '1']);
  assert.match(w.out, /please check X/);
});

test('read --since above the cursor does not skip the gap', () => {
  add('e');
  S.as('e')(['join']);
  const r = S.as('d')(['post', '@e first']);
  const first = +r.out.match(/posted #(\d+)/)[1];
  S.as('d')(['post', '@e second']);
  const read = S.as('e')(['read', '--since', String(first)]);
  assert.match(read.out, /cursor stays/);
  const w = S.as('e')(['wait', '--timeout', '1']);
  assert.match(w.out, /@e first/);
});

test('quoted mentions, path-like mentions and prototype names wake nobody', () => {
  add('q');
  const r1 = S.as('q')(['post', 'talking about `@all` and @name/@all here']);
  assert.match(r1.out, /no one woken/, r1.out);
  const r2 = S.as('q')(['post', 'hi @constructor and @__proto__']);
  assert.match(r2.out, /no one woken/, r2.out);
  const r3 = S.as('q')(['post', 'see ``@a1`` and `@a2\nstill code` and\n~~~\n@a3\n~~~\nand @monitor']);
  assert.match(r3.out, /no one woken/, r3.out);
  assert.notEqual(run(root, ['--swarm', S.id, '--as', 'constructor', 'act', 'x']).code, 0);
  assert.notEqual(S.as('q')(['post', '--channel', 'constructor', 'x']).code, 0);
});

test('a channel post naming a non-subscriber is refused, archive needs the creator', () => {
  add('h');
  assert.equal(S.as('h')(['channel', 'create', 'api']).code, 0);
  S.as('h')(['channel', 'subscribe', 'api']);
  const r = S.as('h')(['post', '--channel', 'api', '@d please look']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /cannot see #api/);
  const blind = S.as('d')(['post', '--channel', 'api', 'hello']);
  assert.notEqual(blind.code, 0);
  assert.match(blind.out, /subscribe first/);
  assert.notEqual(S.as('d')(['channel', 'archive', 'api']).code, 0);
  assert.equal(S.as('h')(['channel', 'archive', 'api']).code, 0);
  assert.match(S.as('d')(['channel', 'subscribe', 'api']).out, /archived/);
});

test('models are validated and inherit means no model parameter', () => {
  assert.notEqual(add('m1', 'x', ['--model', 'gpt-9']).code, 0);
  assert.match(add('m2', 'x', ['--model', 'haiku']).out, /model: "haiku"/);
  assert.notEqual(C(['model', '--name', 'm2', '--model', 'gpt-9']).code, 0);
  assert.match(C(['model', '--name', 'm2', '--model', 'inherit']).out, /no model parameter/);
});

test('wait --since above the cursor keeps the skipped posts unread; a filtered read with no match says so', () => {
  add('ws');
  add('wp');
  const W = S.as('ws');
  W(['join']);
  const first = +S.as('wp')(['post', '@ws first']).out.match(/#(\d+)/)[1];
  S.as('wp')(['post', '@ws second']);
  const w1 = W(['wait', '--since', String(first), '--timeout', '1']);
  assert.match(w1.out, /second/);
  assert.match(w1.out, /cursor stays/);
  assert.match(W(['wait', '--timeout', '1']).out, /@ws first/);
  assert.match(W(['read', '--by', 'nobody']).out, /no matching posts/);
});

test('an added member counts as never joined only after the whole batch of adds', () => {
  add('j1');
  add('j2');
  const mf = path.join(S.dir, 'members.json');
  const r = JSON.parse(fs.readFileSync(mf, 'utf8'));
  // Every other unjoined member of the shared swarm is aged too, so j2 is the only fresh add.
  for (const [n, m] of Object.entries(r.members)) if (n !== 'j2' && !fs.existsSync(path.join(S.dir, 'state', `${n}.json`))) m.created_at = Date.now() - 4 * 60000;
  fs.writeFileSync(mf, JSON.stringify(r));
  const st = (n) => C(['status']).out.match(new RegExp(`^${n}\\s+worker\\s+(\\w+)`, 'm'))[1];
  assert.equal(st('j1'), 'starting');
  S.as('j2')(['join']);
  assert.equal(st('j1'), 'stopped');
});

test('a rejoining instance stops the old instance\'s wait', async () => {
  add('rj');
  const R = S.as('rj');
  R(['join']);
  const old = runAsync(root, ['--swarm', S.id, '--as', 'rj', 'wait', '--timeout', '60']);
  const sf = path.join(S.dir, 'state', 'rj.json');
  for (let i = 0; i < 50 && !JSON.parse(fs.readFileSync(sf, 'utf8')).wait_pid; i++) await sleep(100);
  R(['join']);
  const t = Date.now();
  await old;
  assert.ok(Date.now() - t < 5000);
  assert.match(R(['wait', '--timeout', '1']).out, /No post for you/);
});

test('killing an owner moves its helpers to the next owner up, and mentions of it follow', async () => {
  add('k');
  S.as('k')(['add', '--name', 'kh', '--brief', 'help k']);
  assert.match(C(['kill', '--name', 'k']).out, /kh\) now report to coordinator/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(S.dir, 'members.json'), 'utf8')).members.kh.owner, 'coordinator');
  assert.match(S.as('kh')(['post', '@k [done] helped']).out, /→ @coordinator/);
  assert.deepEqual((await pagePost(S.server, S.id, '@k are you there')).to, ['coordinator']);
  assert.deepEqual((await pagePost(S.server, S.id, '@monitor please look')).to, ['coordinator']);
});

test('the page lists posts waiting on the user until a reply addressed to them', async () => {
  add('ask1');
  add('ask2');
  S.as('ask1')(['post', '@user pick a name']);
  S.as('ask2')(['post', '@coordinator [needs-you] Postgres or SQLite?']);
  const asks = async () => JSON.parse((await get(S.server.port, `/api/swarm?swarm=${S.id}`)).body).summary.asks.map((a) => a.agent).filter((n) => n.startsWith('ask'));
  assert.deepEqual(await asks(), ['ask1', 'ask2']);
  await pagePost(S.server, S.id, '@ask1 call it Hive');
  assert.deepEqual(await asks(), ['ask2']);
  await pagePost(S.server, S.id, 'Postgres'); // no mention: goes to the coordinator, who relays [needs-you]
  assert.deepEqual(await asks(), []);
});

test('the page decodes a body split inside a multibyte character', async () => {
  const body = Buffer.from(JSON.stringify({ text: 'split → test' }));
  const cut = body.indexOf(Buffer.from('→')) + 1;
  const res = await new Promise((resolve, reject) => {
    const c = net.connect(S.server.port, '127.0.0.1', async () => {
      c.write(`POST /api/post?swarm=${S.id} HTTP/1.1\r\nHost: 127.0.0.1:${S.server.port}\r\nContent-Type: application/json\r\nX-Swarm-Token: ${S.server.token}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`);
      c.write(body.subarray(0, cut));
      await sleep(200);
      c.end(body.subarray(cut));
    });
    let b = '';
    c.on('data', (d) => (b += d));
    c.on('end', () => resolve(b));
    c.on('error', reject);
  });
  const seq = JSON.parse(res.match(/\{.*\}/)[0]).seq; // the reply is chunked
  assert.equal(S.board().find((x) => x.seq === seq).text, 'split → test');
});

test('work between waits resets the idle count', () => {
  add('f');
  const F = S.as('f');
  F(['join']);
  F(['wait', '--timeout', '1']);
  F(['wait', '--timeout', '1']);
  F(['act', 'working']);
  assert.match(F(['wait', '--timeout', '1']).out, /Run the same wait again/);
  F(['wait', '--timeout', '1']);
  assert.match(F(['wait', '--timeout', '1']).out, /End your turn now/);
});

test('a stale wait_pid of a live but unrelated process does not block a new wait', () => {
  add('g');
  const G = S.as('g');
  G(['join']);
  const sf = path.join(S.dir, 'state', 'g.json');
  const st = JSON.parse(fs.readFileSync(sf, 'utf8'));
  fs.writeFileSync(sf, JSON.stringify({ ...st, wait_pid: process.pid, wait_hb: Date.now() - 600000 }));
  assert.match(G(['wait', '--timeout', '1']).out, /No post for you/);
});

test('a post after [done] says it reopened the swarm', () => {
  const S2 = start(newRoot());
  const C2 = S2.as('coordinator');
  C2(['add', '--name', 'w', '--brief', 'x']);
  assert.match(C2(['post', '[done] all good']).out, /marked finished/);
  assert.match(C2(['post', '@w one more thing']).out, /reopened/);
  C2(['post', '[done] all good']);
  // Once finished, a live member reads as finished, not working off a fresh heartbeat.
  const row = (out, n) => out.split('\n').find((l) => l.trim().startsWith(n));
  assert.match(row(C2(['status']).out, 'coordinator'), /\bfinished\b/);
  assert.match(C2(['add', '--name', 'w2', '--brief', 'x']).out, /reopened/);
  assert.doesNotMatch(row(C2(['status']).out, 'coordinator'), /\bfinished\b/);
  // A torn last line (a writer killed mid-append) must not swallow the next post.
  fs.appendFileSync(path.join(S2.dir, 'board.jsonl'), '{"seq":99,"agent":"w","text":"torn');
  const n = +C2(['post', 'after the tear']).out.match(/#(\d+)/)[1];
  assert.match(C2(['read', '--seqs', String(n)]).out, /after the tear/);
});

test('--help never starts anything, and bin wrappers work from any directory with odd root paths', () => {
  const r = newRoot();
  assert.match(run(r, ['start', '--help']).out, /usage:/);
  assert.match(run(r, ['serve', '--help']).out, /usage:/);
  assert.equal(fs.existsSync(path.join(r, 'server.json')), false);
  const rel = `odd 'q' $x`;
  const out = execFileSync(process.execPath, [CLI, 'start', '--title', 't'], { cwd: r, env: { ...process.env, ...HARNESS, SWARM_ROOT: rel }, encoding: 'utf8' });
  servers.push(JSON.parse(fs.readFileSync(path.join(r, rel, 'server.json'), 'utf8')).pid);
  const id = out.match(/Swarm (\S+) started/)[1];
  const env = { ...process.env };
  delete env.SWARM_ROOT;
  assert.match(execFileSync(path.join(r, rel, id, 'bin', 'coordinator'), ['status'], { cwd: '/', env, encoding: 'utf8' }), /coordinator/);
});

test('the server refuses foreign Host headers and bad /api/file paths', async () => {
  const port = S.server.port;
  assert.equal((await get(port, '/api/swarms')).status, 200);
  assert.equal((await get(port, '/api/swarms', { host: `evil.example:${port}` })).status, 403);
  assert.equal((await get(port, `/api/raw?swarm=${S.id}`, { host: `evil.example:${port}` })).status, 403);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-shot-'));
  roots.push(dir);
  const png = path.join(dir, 'ok.png');
  fs.writeFileSync(png, 'PNG');
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'TOP SECRET');
  fs.symlinkSync(path.join(dir, 'secret.txt'), path.join(dir, 'link.png'));
  add('shot');
  S.as('shot')(['post', `Screenshot: ${png} | fine\nScreenshot: ${path.join(dir, 'link.png')}\nmid-line Screenshot: ${path.join(dir, 'mid.png')}`]);
  fs.writeFileSync(path.join(dir, 'mid.png'), 'PNG');
  const f = (p) => get(port, `/api/file?swarm=${S.id}&path=${encodeURIComponent(p)}`);
  assert.equal((await f(png)).status, 200);
  assert.equal((await f(path.join(dir, 'link.png'))).status, 404);
  assert.equal((await f(path.join(dir, 'mid.png'))).status, 404);
  assert.equal((await f(path.join(dir, 'ok'))).status, 404);

  const msgs = JSON.parse((await get(port, `/api/messages?swarm=${S.id}&limit=-5`)).body).messages;
  assert.equal(msgs.length, 1);

  const sum = JSON.parse((await get(port, `/api/swarm?swarm=${S.id}`)).body).summary;
  assert.equal(sum.briefs.a1, 'hand off to @a1 when done');
  assert.ok(sum.shots.some((x) => x.path === png));

  // A corrupt swarm dir must not break the list (the monitor test below shows ticks survive it too).
  fs.mkdirSync(path.join(root, 'corrupt'));
  fs.writeFileSync(path.join(root, 'corrupt', 'swarm.json'), JSON.stringify({ title: 'bad', created_at: Date.now() }));
  fs.writeFileSync(path.join(root, 'corrupt', 'members.json'), 'null');
  assert.equal(run(root, ['list']).code, 0);
  assert.equal((await get(port, '/api/swarms')).status, 200);
});

test('server.json is owner-only, and a restart keeps the token', async () => {
  const r = newRoot();
  const T = start(r);
  assert.equal(fs.statSync(path.join(r, 'server.json')).mode & 0o777, 0o600);
  process.kill(T.server.pid);
  while (alive(T.server.pid)) await sleep(50);
  assert.match(run(r, ['open', '--swarm', T.id]).out, /#pair=[0-9a-f]{32}\n$/);
  const now = JSON.parse(fs.readFileSync(path.join(r, 'server.json'), 'utf8'));
  servers.push(now.pid);
  assert.equal(now.token, T.server.token);
});

function pairTrade(port, code, origin) {
  return new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port, agent: false, method: 'POST', path: '/api/pair', headers: { 'X-Swarm-Pair': code, ...(origin ? { Origin: origin } : {}) } }, (r) => {
      let b = '';
      r.on('data', (c) => (b += c));
      r.on('end', () => resolve({ status: r.statusCode, body: b ? JSON.parse(b) : {} }));
    });
    q.on('error', reject);
    q.end();
  });
}

test('reads need the token, and UI links carry a one-time pairing code instead of it', async () => {
  const port = S.server.port;
  for (const url of ['/api/swarms', `/api/swarm?swarm=${S.id}`, `/api/messages?swarm=${S.id}`, `/api/raw?swarm=${S.id}`, `/api/file?swarm=${S.id}&path=/x.png`]) {
    assert.equal((await get(port, url, { token: '' })).status, 401, url);
    assert.equal((await get(port, url, { token: 'f'.repeat(32) })).status, 401, url);
  }
  assert.equal((await get(port, '/', { token: '' })).status, 200);
  assert.equal((await get(port, '/api/ping', { token: '' })).status, 200);

  const link = run(root, ['open', '--swarm', S.id]).out.trim();
  assert.ok(!link.includes(S.server.token), link);
  const code = link.match(/#pair=([0-9a-f]{32})$/)[1];
  assert.equal((await pairTrade(port, code, 'http://evil.example')).status, 403);
  const first = await pairTrade(port, code, `http://127.0.0.1:${port}`);
  assert.deepEqual(first, { status: 200, body: { token: S.server.token } });
  assert.equal((await pairTrade(port, code)).status, 403); // single use
  assert.equal((await pairTrade(port, 'not-a-code')).status, 403);

  const stale = run(root, ['open', '--swarm', S.id]).out.trim().match(/#pair=([0-9a-f]{32})$/)[1];
  const old = new Date(Date.now() - 16 * 60000);
  fs.utimesSync(path.join(root, 'pairs', stale), old, old);
  assert.equal((await pairTrade(port, stale)).status, 403); // expired
});

test('the server exits when idle with every swarm finished, a reopening post restarts it, and stop stops it', { timeout: 20000 }, async () => {
  const r = newRoot();
  const env = { SWARM_IDLE_EXIT_MS: '1000' };
  const T = start(r, [], env);
  T.as('coordinator')(['post', '[done] finished'], { env });
  for (let i = 0; i < 100 && alive(T.server.pid); i++) await sleep(100);
  assert.equal(alive(T.server.pid), false);
  assert.match(T.as('coordinator')(['post', 'one more thing'], { env }).out, /reopened/);
  const again = JSON.parse(fs.readFileSync(path.join(r, 'server.json'), 'utf8'));
  servers.push(again.pid);
  assert.notEqual(again.pid, T.server.pid);
  assert.ok(alive(again.pid));
  assert.match(run(r, ['stop']).out, /stopped/);
  assert.equal(alive(again.pid), false);
  assert.match(run(r, ['stop']).out, /no UI server/);
});

// A stand-in server: "legacy" answers a bare {ok} as pre-version servers did; "foreign" claims another root.
const FAKE = `import http from 'node:http'; import fs from 'node:fs';
const [mode, file] = process.argv.slice(3);
const s = http.createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(mode === 'legacy' ? { ok: true } : { ok: true, pid: process.pid, root: '/elsewhere' })); });
s.listen(0, '127.0.0.1', () => fs.writeFileSync(file, JSON.stringify({ port: s.address().port, pid: mode === 'legacy' ? process.pid : 999999, token: 'ab'.repeat(16) })));`;
async function fakeServer(mode) {
  const r = newRoot();
  fs.mkdirSync(path.join(r, 's1'));
  fs.writeFileSync(path.join(r, 's1', 'swarm.json'), JSON.stringify({ title: 's1', created_at: Date.now() }));
  const script = path.join(r, 'swarm.mjs');
  fs.writeFileSync(script, FAKE);
  const child = spawn(process.execPath, [script, 'serve', mode, path.join(r, 'server.json')], { stdio: 'ignore' });
  servers.push(child.pid);
  while (!fs.existsSync(path.join(r, 'server.json'))) await sleep(50);
  return { r, child, fake: JSON.parse(fs.readFileSync(path.join(r, 'server.json'), 'utf8')) };
}

test('open replaces an older server of this root, and ignores a server of another root on the port', async () => {
  for (const mode of ['legacy', 'foreign']) {
    const { r, child, fake } = await fakeServer(mode);
    const url = (await runAsync(r, ['open', '--swarm', 's1'])).out;
    const now = JSON.parse(fs.readFileSync(path.join(r, 'server.json'), 'utf8'));
    servers.push(now.pid);
    assert.notEqual(now.port, fake.port, url);
    assert.match(url, new RegExp(`127\\.0\\.0\\.1:${now.port}/.*#pair=[0-9a-f]{32}`));
    assert.equal(now.token, fake.token);
    assert.equal(alive(child.pid), mode === 'foreign');
  }
});

test('open waits out a server stalled on a stale board lock instead of starting a twin', { timeout: 40000 }, async () => {
  const r = newRoot();
  const T = start(r);
  fs.mkdirSync(path.join(T.dir, '.lock'));
  fs.writeFileSync(path.join(T.dir, '.lock', 'owner'), '99999.dead');
  const posted = pagePost(T.server, T.id, 'while locked');
  await sleep(300);
  const out = (await runAsync(r, ['open', '--swarm', T.id])).out;
  assert.match(out, new RegExp(`:${T.server.port}/`));
  assert.equal(JSON.parse(fs.readFileSync(path.join(r, 'server.json'), 'utf8')).pid, T.server.pid);
  assert.equal((fs.readFileSync(path.join(r, 'server.log'), 'utf8').match(/swarm UI on/g) || []).length, 1);
  assert.ok((await posted).ok);
});

test('concurrent start calls share one server', async () => {
  const r = newRoot();
  const [x, y] = await Promise.all([runAsync(r, ['start', '--title', 'one']), runAsync(r, ['start', '--title', 'two'])]);
  const server = JSON.parse(fs.readFileSync(path.join(r, 'server.json'), 'utf8'));
  servers.push(server.pid);
  assert.equal(x.code, 0, x.out);
  assert.equal(y.code, 0, y.out);
  const started = fs.readFileSync(path.join(r, 'server.log'), 'utf8').match(/swarm UI on/g) || [];
  assert.equal(started.length, 1);
});

test('the monitor nudges every stopped member exactly once, past the post rate limit', { timeout: 40000 }, async () => {
  // Hand-built swarm in the shared root: 7 workers that left with a 2-minute-old mention, plus one
  // member that never joined. The running server's monitor picks it up on its next tick.
  const id = 'handbuilt';
  const dir = path.join(root, id);
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  const old = Date.now() - 300000;
  const names = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'never', 'hlp'];
  const base = { owner: 'coordinator', model: 'inherit', workspace: 'inherit', wake_mode: 'mentions', channels: [], created_at: old, killed: false };
  const members = { coordinator: { ...base, owner: null, role: 'coordinator' }, monitor: { ...base, role: 'monitor' } };
  for (const n of names) members[n] = { ...base, role: 'worker', brief_seq: 1 };
  members.hlp.owner = 'w1'; // a helper that never joined: its owner, not the coordinator, must be told
  fs.writeFileSync(path.join(dir, 'swarm.json'), JSON.stringify({ version: 1, swarm_id: id, title: 'hand', created_at: old, cwd: '/', done: false }));
  fs.writeFileSync(path.join(dir, 'members.json'), JSON.stringify({ title: 'hand', channels: {}, members }));
  fs.writeFileSync(path.join(dir, 'board.jsonl'), `${JSON.stringify({ seq: 1, agent: 'coordinator', text: 'go', time: Date.now() - 120000, channel: 'main', to: names })}\n`);
  for (const n of names.slice(0, 7)) fs.writeFileSync(path.join(dir, 'state', `${n}.json`), JSON.stringify({ phase: 'left', hb: old, last_read_seq: 0 }));
  const nudges = () => fs.readFileSync(path.join(dir, 'board.jsonl'), 'utf8').split('\n').filter((l) => l.includes('[nudge]'));
  const deadline = Date.now() + 15000;
  while (nudges().length < 9 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
  assert.equal(nudges().length, 9);
  assert.ok(nudges().some((l) => l.includes('never joined')));
  assert.ok(nudges().some((l) => l.includes('"to":["w1"]') && l.includes('@w1 [nudge] hlp')));
  await new Promise((r) => setTimeout(r, 11000)); // one more monitor tick must not repeat them
  assert.equal(nudges().length, 9);
});

test('land merges branch members into the checkout and stops cleanly on a conflict', () => {
  Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' });
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-repo-'));
  roots.push(repo);
  g(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'f.txt'), 'base\n');
  g(repo, 'add', '.');
  g(repo, 'commit', '-qm', 'base');
  const T = start(newRoot(), ['--cwd', repo]);
  const Cl = T.as('coordinator');
  const wt = {};
  for (const n of ['w1', 'w2', 'w3', 'w4', 'sh']) assert.equal(Cl(['add', '--name', n, '--workspace', 'branch', '--brief', 'x']).code, 0);
  for (const n of ['w1', 'w2', 'w3', 'w4']) {
    wt[n] = `${repo}-wt-${n}`;
    roots.push(wt[n]);
    g(repo, 'worktree', 'add', '-q', '-b', n, wt[n]);
    assert.doesNotMatch(T.as(n)(['join'], { cwd: wt[n] }).out, /STOP/);
  }
  assert.match(T.as('sh')(['join'], { cwd: repo }).out, /STOP: .*shared working copy/);
  const commit = (n, file, text) => {
    fs.writeFileSync(path.join(wt[n], file), text);
    g(wt[n], 'add', '.');
    g(wt[n], 'commit', '-qm', `${n} work`);
  };
  commit('w1', 'a.txt', 'new\n');
  commit('w2', 'f.txt', 'two\n');
  commit('w3', 'f.txt', 'three\n');
  commit('w4', 'b.txt', 'four\n');
  fs.writeFileSync(path.join(wt.w4, 'b.txt'), 'four, still editing\n');
  assert.match(Cl(['status']).out, /branch w1/);

  assert.notEqual(T.as('w1')(['land']).code, 0);
  const head = g(repo, 'rev-parse', 'HEAD');
  assert.match(Cl(['land', '--dry-run']).out, /w1: would merge w1 \(1 commit\)/);
  assert.equal(g(repo, 'rev-parse', 'HEAD'), head);
  fs.writeFileSync(path.join(repo, 'f.txt'), 'dirty\n');
  assert.match(Cl(['land']).out, /uncommitted changes/);
  g(repo, 'checkout', '--', 'f.txt');

  const out = Cl(['land']).out;
  assert.match(out, /w1: merged w1/);
  assert.match(out, /w2: merged w2/);
  assert.match(out, /w3: conflicts with main in f\.txt; merge aborted/);
  assert.match(out, /w4: uncommitted changes/);
  assert.match(out, /sh: no branch recorded/);
  assert.equal(g(repo, 'status', '--porcelain'), '');
  assert.equal(fs.readFileSync(path.join(repo, 'f.txt'), 'utf8'), 'two\n');
  assert.ok(fs.existsSync(path.join(repo, 'a.txt')));
  const rec = T.board().at(-1);
  assert.match(rec.text, /^Landed into main: merged w1, w2; conflicts w3; skipped w4, sh\.$/);
  assert.deepEqual(rec.to, []);

  // The author resolves in its own worktree; the next land takes it and skips what is already in.
  g(wt.w3, 'merge', '-q', 'main', '-X', 'theirs');
  const again = Cl(['land', '--name', 'w1,w3']).out;
  assert.match(again, /w1: w1 has nothing new/);
  assert.match(again, /w3: merged w3/);
});

test('a worker editing its worktree between board commands stays working, not quiet', () => {
  // Regression: a worker running long tests with no board command for 15 minutes was marked quiet,
  // and the monitor posted a false [stall] while it was still working.
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' } }).trim();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-repo-'));
  roots.push(repo);
  g(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'f.txt'), 'base\n');
  g(repo, 'add', '.');
  g(repo, 'commit', '-qm', 'base');
  const T = start(newRoot(), ['--cwd', repo]);
  const Cl = T.as('coordinator');
  assert.equal(Cl(['add', '--name', 'qw', '--workspace', 'branch', '--brief', 'x']).code, 0);
  const wt = `${repo}-wt-qw`;
  roots.push(wt);
  g(repo, 'worktree', 'add', '-q', '-b', 'qw', wt);
  assert.equal(T.as('qw')(['join'], { cwd: wt }).code, 0);
  const sf = path.join(T.dir, 'state', 'qw.json');
  fs.writeFileSync(sf, JSON.stringify({ ...JSON.parse(fs.readFileSync(sf, 'utf8')), phase: 'working', hb: Date.now() - 20 * 60000 }));
  assert.match(Cl(['status']).out, /qw\s+worker\s+quiet/);
  fs.writeFileSync(path.join(wt, 'f.txt'), 'editing\n');
  assert.match(Cl(['status']).out, /qw\s+worker\s+working/);
});

test('run keeps a member working for as long as its command runs, and passes its exit code through', async () => {
  assert.equal(add('rw').code, 0);
  assert.equal(S.as('rw')(['join']).code, 0);
  const sf = path.join(S.dir, 'state', 'rw.json');
  const age = () => fs.writeFileSync(sf, JSON.stringify({ ...JSON.parse(fs.readFileSync(sf, 'utf8')), phase: 'working', hb: Date.now() - 20 * 60000 }));
  const st = () => C(['status']).out.match(/^rw\s+worker\s+(\S+)/m)[1];
  assert.match(S.as('rw')(['run', 'node']).out, /usage: run -- /);
  const job = runAsync(root, ['--swarm', S.id, '--as', 'rw', 'run', '--', process.execPath, '-e', 'setTimeout(() => process.exit(3), 2500)']);
  const deadline = Date.now() + 2000;
  while (!JSON.parse(fs.readFileSync(sf, 'utf8')).run_pid && Date.now() < deadline) await sleep(50);
  age(); // the board heartbeat goes stale while the command runs
  assert.equal(st(), 'working');
  assert.equal((await job).code, 3);
  assert.equal(JSON.parse(fs.readFileSync(sf, 'utf8')).run_pid, null);
  age();
  assert.equal(st(), 'quiet');
});

test('start refuses outside Claude Code, pointing a Paseo agent to /pswarm, and tips Claude Code inside Paseo', () => {
  const root = path.join(newRoot(), 'root');
  const refused = (env) => {
    const r = run(root, ['start', '--title', 't'], { env });
    assert.equal(r.code, 2, r.out);
    assert.doesNotMatch(r.out, /\n\s+at /, 'no stack trace');
    assert.equal(fs.existsSync(root), false, 'nothing written under the root');
    return r.out;
  };
  const plain = refused({ CLAUDECODE: '' });
  assert.match(plain, /^\/swarm needs Claude Code, and CLAUDECODE=1 is not set here/);
  assert.doesNotMatch(plain, /pswarm/);
  assert.match(refused({ CLAUDECODE: '', PASEO_AGENT_ID: 'a1' }), /This is a Paseo agent \(PASEO_AGENT_ID is set\), so use \/pswarm instead: npx skills add RoryDotGG\/skills --skill pswarm/);

  const T = start(root, [], { PASEO_AGENT_ID: 'a1' });
  assert.ok(T.id);
  const tip = run(root, ['start', '--title', 't2'], { env: { PASEO_AGENT_ID: 'a1' } });
  assert.match(tip.out, /^Tip: this Claude Code runs inside Paseo, where \/pswarm runs swarms on any Paseo provider/m);
  assert.doesNotMatch(run(root, ['start', '--title', 't3']).out, /Tip:/);
});
