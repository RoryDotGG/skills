// Regression tests for the Paseo parts of skills/pswarm/scripts/pswarm.mjs: spawning through `paseo run`,
// delivery through `paseo send`, status from `paseo ls`, kill and respawn. The board itself is the same
// code as /swarm and is covered by swarm.test.mjs. Each test drives the real CLI and UI server against a
// throwaway PSWARM_ROOT and a fake `paseo` CLI (PASEO_CLI) that records its calls. Run: node --test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'pswarm', 'scripts', 'pswarm.mjs');
const tmp = [];
const servers = [];
after(() => {
  for (const pid of servers) {
    try {
      process.kill(pid);
    } catch {}
  }
  for (const d of tmp) fs.rmSync(d, { recursive: true, force: true });
});
const mkdtemp = (p) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  tmp.push(d);
  return d;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The fake keeps agents in agents.json ({id: status}), their workspaces in ws.json, and appends every call to
// calls.jsonl. Like the real CLI it gives every agent a new id, prints "Created workspace" on stderr (its --json
// has no workspace; `ls` carries workspaceId), creates the workspace before the agent, and rejects a mode the
// target provider does not have. `run` fails after creating the workspace while a file named fail-run exists,
// runs the shell command in on-run first if that file exists, and `inspect` returns inspect.json if present.
// `ls` fails while fail-ls exists and omits the ids listed in hide-ls; `workspace ls` lists workspaces.json.
// With a path in worktree-dir, a new workspace checks its branch out there as a real git worktree.
// `permit ls` lists permits.json: pending permission prompts in the real CLI's shape.
const FAKE = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), cp = require('child_process');
const dir = process.env.FAKE_PASEO_DIR, a = process.argv.slice(2);
if (a[0] === 'run' && fs.existsSync(path.join(dir, 'on-run'))) cp.execSync(fs.readFileSync(path.join(dir, 'on-run'), 'utf8'), { stdio: 'ignore' });
const load = (f, d) => fs.existsSync(path.join(dir, f)) ? JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) : d;
const agents = load('agents.json', {}), wss = load('ws.json', {});
const save = () => { fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify(agents)); fs.writeFileSync(path.join(dir, 'ws.json'), JSON.stringify(wss)); };
const opt = (k) => a.includes(k) ? a[a.indexOf(k) + 1] : undefined;
const MODES = { claude: ['plan', 'default', 'acceptEdits', 'auto', 'bypassPermissions'], codex: ['auto', 'auto-review', 'full-access'] };
const call = { args: a, env_agent: process.env.PASEO_AGENT_ID || null };
if (opt('--prompt-file')) call.prompt = fs.readFileSync(opt('--prompt-file'), 'utf8');
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify(call) + '\\n');
if (a[0] === 'ls' && fs.existsSync(path.join(dir, 'fail-ls'))) process.exit(1);
const hidden = fs.existsSync(path.join(dir, 'hide-ls')) ? fs.readFileSync(path.join(dir, 'hide-ls'), 'utf8').split('\\n') : [];
if (a[0] === 'ls') console.log(JSON.stringify(Object.entries(agents).filter(([id]) => !hidden.includes(id)).map(([id, status]) => ({ id, status, workspaceId: wss[id] || 'wks_shared' }))));
else if (a[0] === 'inspect') console.log(JSON.stringify(load('inspect.json', { Id: a[1], Provider: 'claude', Model: 'claude-opus-5-5', Mode: 'auto', Thinking: 'high' })));
else if (a[0] === 'run') {
  const prov = (opt('--provider') || 'claude').split('/')[0];
  if (opt('--mode') && !MODES[prov].includes(opt('--mode'))) { console.error("Error: Invalid mode '" + opt('--mode') + "' for provider '" + prov + "'"); process.exit(1); }
  const n = load('seq.json', 1) + 1;
  fs.writeFileSync(path.join(dir, 'seq.json'), String(n));
  const id = 'agent-' + n;
  let ws = opt('--workspace');
  if (opt('--new-workspace')) {
    ws = 'wks_' + n;
    cp.execFileSync('git', ['-C', opt('--cwd'), 'branch', opt('--new-branch'), opt('--base')]);
    if (fs.existsSync(path.join(dir, 'worktree-dir'))) cp.execFileSync('git', ['-C', opt('--cwd'), 'worktree', 'add', '-q', fs.readFileSync(path.join(dir, 'worktree-dir'), 'utf8'), opt('--new-branch')]);
    console.error('Created workspace ' + ws + ' - x');
  }
  if (fs.existsSync(path.join(dir, 'fail-run'))) { console.error('provider unavailable'); process.exit(1); }
  agents[id] = 'running';
  if (ws) wss[id] = ws;
  save();
  console.log(JSON.stringify({ agentId: id, status: 'running', provider: prov }, null, 2));
} else if (a[0] === 'send') { agents[a[1]] = 'running'; save(); console.log('{}'); }
else if (a[0] === 'archive') { delete agents[a[1]]; save(); }
else if (a[0] === 'workspace' && a[1] === 'archive') console.log('{}');
else if (a[0] === 'workspace' && a[1] === 'ls') console.log(JSON.stringify(load('workspaces.json', [])));
else if (a[0] === 'permit' && a[1] === 'ls') console.log(JSON.stringify(load('permits.json', [])));
`;

function setup({ cwd } = {}) {
  const root = mkdtemp('pswarm-test-');
  const fake = mkdtemp('pswarm-fake-');
  const bin = path.join(fake, 'paseo');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  // CLAUDECODE is set explicitly (a Codex agent in Paseo has none), so no run inherits Claude Code's.
  const env = { ...process.env, CLAUDECODE: '', PSWARM_ROOT: root, PASEO_CLI: bin, FAKE_PASEO_DIR: fake, PSWARM_TICK_MS: '300', PSWARM_PERMIT_GRACE_MS: '600', PASEO_AGENT_ID: 'coord-1' };
  const run = (args, { input = '', agent = 'coord-1', dir } = {}) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [CLI, ...args], { env: { ...env, PASEO_AGENT_ID: agent ?? '' }, input, cwd: dir, encoding: 'utf8' }) };
    } catch (e) {
      return { code: e.status, out: `${e.stdout}${e.stderr}` };
    }
  };
  const agents = () => JSON.parse(fs.readFileSync(path.join(fake, 'agents.json'), 'utf8'));
  const setAgent = (id, status) => {
    const a = fs.existsSync(path.join(fake, 'agents.json')) ? agents() : {};
    if (status === null) delete a[id];
    else a[id] = status;
    fs.writeFileSync(path.join(fake, 'agents.json'), JSON.stringify(a));
  };
  setAgent('coord-1', 'running');
  const calls = (cmd) => {
    const f = path.join(fake, 'calls.jsonl');
    const all = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    return cmd ? all.filter((c) => c.args[0] === cmd) : all;
  };
  const r = run(['start', '--title', 'test', ...(cwd ? ['--cwd', cwd] : [])]);
  assert.equal(r.code, 0, r.out);
  const server = JSON.parse(fs.readFileSync(path.join(root, 'server.json'), 'utf8'));
  servers.push(server.pid);
  const id = r.out.match(/Swarm (\S+) started/)[1];
  const as = (name, agent = name === 'coordinator' ? 'coord-1' : null) => (args, opts = {}) => run(['--swarm', id, '--as', name, ...args], { agent, ...opts });
  const members = () => JSON.parse(fs.readFileSync(path.join(root, id, 'members.json'), 'utf8')).members;
  const state = (n) => JSON.parse(fs.readFileSync(path.join(root, id, 'state', `${n}.json`), 'utf8'));
  return { root, fake, id, server, as, C: as('coordinator'), calls, agents, setAgent, members, state };
}

async function until(fn, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (fn()) return true;
  return false;
}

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

test('start refuses outside a Paseo agent or without the paseo CLI, pointing Claude Code to /swarm', () => {
  const root = path.join(mkdtemp('pswarm-test-'), 'root');
  const refused = (extra) => {
    const env = { ...process.env, PSWARM_ROOT: root, ...extra };
    delete env.PASEO_AGENT_ID;
    if (extra.PASEO_AGENT_ID) env.PASEO_AGENT_ID = extra.PASEO_AGENT_ID;
    try {
      execFileSync(process.execPath, [CLI, 'start', '--title', 'x'], { env, encoding: 'utf8', stdio: 'pipe' });
    } catch (e) {
      assert.equal(e.status, 2, e.stderr);
      assert.equal(e.stdout, '');
      assert.doesNotMatch(e.stderr, /\n\s+at /, 'no stack trace');
      assert.equal(fs.existsSync(root), false, 'nothing written under the root');
      return e.stderr;
    }
    assert.fail('start did not refuse');
  };
  const toSwarm = /This is Claude Code \(CLAUDECODE=1\), so use \/swarm instead: npx skills add RoryDotGG\/skills --skill swarm/;
  const codex = refused({ CLAUDECODE: '' });
  assert.match(codex, /^\/pswarm needs a Paseo agent with the paseo CLI, and PASEO_AGENT_ID is not set here/);
  assert.doesNotMatch(codex, /\/swarm /);
  assert.match(refused({ CLAUDECODE: '1' }), toSwarm);
  const noCli = { PASEO_AGENT_ID: 'coord-1', PASEO_CLI: path.join(os.tmpdir(), 'no-such-paseo') };
  const down = refused({ ...noCli, CLAUDECODE: '' });
  assert.match(down, /^\/pswarm cannot reach Paseo through `[^`]*no-such-paseo` \(PASEO_CLI; /);
  assert.match(down, /Check that Paseo is running/);
  assert.match(refused({ ...noCli, CLAUDECODE: '1' }), toSwarm);
});

test('add spawns a Paseo agent with the caller\'s settings, and a failed spawn rolls the member back', () => {
  const T = setup();
  const r = T.C(['add', '--name', 'parser', '--prompt-prefix', 'You are a subagent.', '--brief', 'parse things']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Spawned Paseo agent agent-2 \(claude\/claude-opus-5-5, mode auto, thinking high\)/);
  const run = T.calls('run').at(-1);
  const opt = (k) => run.args[run.args.indexOf(k) + 1];
  assert.equal(opt('--provider'), 'claude/claude-opus-5-5');
  assert.equal(opt('--mode'), 'auto');
  assert.equal(opt('--thinking'), 'high');
  assert.ok(run.args.includes(`pswarm=${T.id}`) && run.args.includes('pswarm-member=parser'));
  assert.equal(run.env_agent, 'coord-1', 'spawned from the coordinator, so Paseo parents it');
  assert.match(run.args.at(-1), /^You are a subagent\.\n\nYou are "parser".*\n.*bin\/parser join$/s);
  assert.equal(T.members().parser.agent_id, 'agent-2');

  // Flags win over inherited settings and are validated.
  assert.equal(T.C(['add', '--name', 'x1', '--provider', 'codex/gpt-5.4', '--mode', 'full-access', '--brief', 'b']).code, 0);
  assert.equal(T.calls('run').at(-1).args[T.calls('run').at(-1).args.indexOf('--provider') + 1], 'codex/gpt-5.4');
  assert.match(T.C(['add', '--name', 'x2', '--provider', 'bad provider', '--brief', 'b']).out, /not a valid Paseo provider/);
  assert.equal(T.C(['add', '--name', 'x3', '--provider', 'claude/claude-opus-4-8[1m]', '--brief', 'b']).code, 0, 'a bracketed model suffix is a valid provider');

  // Mode and thinking ids are per provider: they are inherited within the caller's provider only. Another
  // provider gets its own unattended mode, never Paseo's default (Codex's default `auto` asks for approval).
  fs.writeFileSync(path.join(T.fake, 'inspect.json'), JSON.stringify({ Provider: 'claude', Model: 'claude-opus-5-5', Mode: 'bypassPermissions', Thinking: 'high' }));
  const cx = T.C(['add', '--name', 'x4', '--provider', 'codex/gpt-5.4', '--brief', 'b']);
  assert.equal(cx.code, 0, cx.out);
  assert.equal(T.calls('run').at(-1).args[T.calls('run').at(-1).args.indexOf('--mode') + 1], 'auto-review');
  assert.ok(!T.calls('run').at(-1).args.includes('--thinking'));
  assert.equal(T.members().x4.mode, 'auto-review');
  assert.match(T.C(['add', '--name', 'x6', '--provider', 'opencode', '--brief', 'b']).out, /no known unattended mode for provider opencode; pass --mode/);
  assert.equal(T.members().x6, undefined, 'a refused add keeps nothing');
  const asking = T.C(['add', '--name', 'x7', '--provider', 'codex', '--mode', 'auto', '--brief', 'b']);
  assert.equal(asking.code, 0, asking.out);
  assert.match(asking.out, /mode auto on codex stops for approval prompts/);
  assert.equal(T.C(['add', '--name', 'x5', '--provider', 'claude/claude-sonnet-5-5', '--brief', 'b']).code, 0);
  assert.equal(T.calls('run').at(-1).args[T.calls('run').at(-1).args.indexOf('--mode') + 1], 'bypassPermissions');
  fs.rmSync(path.join(T.fake, 'inspect.json'));

  // A spawn failure keeps nothing but the brief, so the same add works once the cause is fixed.
  fs.writeFileSync(path.join(T.fake, 'fail-run'), '');
  const bad = T.C(['add', '--name', 'lexer', '--brief', 'lex things']);
  assert.notEqual(bad.code, 0);
  assert.match(bad.out, /paseo run failed for lexer: provider unavailable[\s\S]*run the same add again/);
  assert.equal(T.members().lexer, undefined);
  fs.rmSync(path.join(T.fake, 'fail-run'));
  assert.equal(T.C(['add', '--name', 'lexer', '--brief', 'lex things']).code, 0);
});

test('a branch member gets a new worktree branched off the checkout\'s current branch', () => {
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();
  const repo = mkdtemp('pswarm-repo-');
  g(repo, 'init', '-q', '-b', 'feature');
  g(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base');
  const T = setup({ cwd: repo });
  const r = T.C(['add', '--name', 'auth', '--workspace', 'branch', '--brief', 'b']);
  assert.equal(r.code, 0, r.out);
  const args = T.calls('run').at(-1).args;
  const opt = (k) => args[args.indexOf(k) + 1];
  const branch = `pswarm-${T.id.slice(-4)}-auth`;
  assert.equal(opt('--new-workspace'), 'worktree');
  assert.equal(opt('--worktree-mode'), 'branch-off');
  assert.equal(opt('--new-branch'), branch);
  assert.equal(opt('--base'), 'feature');
  assert.equal(opt('--cwd'), repo);
  assert.equal(T.members().auth.workspace_id, 'wks_2', 'taken from paseo ls, since run prints it only on stderr');
  assert.equal(T.C(['respawn', '--name', 'auth']).code, 0);
  const re = T.calls('run').at(-1).args;
  assert.equal(re[re.indexOf('--workspace') + 1], 'wks_2', 'a respawn lands in the member\'s own worktree');
  assert.ok(!re.includes('--cwd'));

  // A failed spawn removes the workspace and the empty branch it created, so the same add can be retried.
  fs.writeFileSync(path.join(T.fake, 'fail-run'), '');
  const bad = T.C(['add', '--name', 'db', '--workspace', 'branch', '--brief', 'b']);
  assert.notEqual(bad.code, 0);
  assert.doesNotMatch(bad.out, /Left behind/);
  assert.deepEqual(T.calls('workspace').at(-1).args, ['workspace', 'archive', 'wks_4']);
  assert.equal(g(repo, 'branch', '--list', `pswarm-${T.id.slice(-4)}-db`), '');
  fs.rmSync(path.join(T.fake, 'fail-run'));
  assert.equal(T.C(['add', '--name', 'db', '--workspace', 'branch', '--brief', 'b']).code, 0);

  // A detached checkout has no branch to branch off or land into.
  g(repo, 'checkout', '-q', '--detach');
  assert.match(T.C(['add', '--name', 'auth2', '--workspace', 'branch', '--brief', 'b']).out, /is not on a branch/);
});

test('the server delivers posts to idle joined members once, and leaves running ones alone', { timeout: 30000 }, async () => {
  const T = setup();
  assert.equal(T.C(['add', '--name', 'w1', '--brief', 'b1']).code, 0);
  assert.equal(T.C(['add', '--name', 'w2', '--brief', 'b2']).code, 0);
  const w1 = T.as('w1', 'agent-2');
  assert.match(w1(['join']).out, /Never wait, poll or sleep/);
  T.as('w2', 'agent-3')(['join']);
  T.setAgent('agent-2', 'idle');
  T.setAgent('coord-1', 'idle');
  // w2 stays running: it reads the board itself.
  T.C(['post', '@w1 @w2 next: build the parser']);
  assert.ok(await until(() => T.calls('send').some((c) => c.args[1] === 'agent-2')), 'w1 was woken');
  const sent = T.calls('send').find((c) => c.args[1] === 'agent-2');
  assert.deepEqual(sent.args.slice(2, 5), ['--behavior', 'queue', '--no-wait']);
  assert.match(sent.prompt, /^\[pswarm\] New board posts for "w1"[\s\S]*coordinator → @w1 @w2 .*next: build the parser/);
  assert.equal(sent.env_agent, null, 'the server sends as the harness, not as the coordinator');
  // The cursor moves once the send has returned, a moment after the fake records the call.
  assert.ok(await until(() => T.state('w1').last_read_seq === 3), 'w1\'s cursor moved past the delivered posts');

  // Once only, even when it goes idle again; nothing to the running w2 or to the coordinator, which had nothing.
  T.setAgent('agent-2', 'idle');
  await sleep(1500);
  assert.equal(T.calls('send').filter((c) => c.args[1] === 'agent-2').length, 1);
  assert.equal(T.calls('send').filter((c) => c.args[1] !== 'agent-2').length, 0);

  // w1's [done] reaches the idle coordinator.
  w1(['post', '@coordinator [done] parser built']);
  assert.ok(await until(() => T.calls('send').some((c) => c.args[1] === 'coord-1' && /\[done\] parser built/.test(c.prompt))));

  // After the coordinator's [done], workers are no longer woken, but a user post still reaches the coordinator.
  T.setAgent('coord-1', 'running');
  T.C(['post', '[done] all finished']);
  T.setAgent('coord-1', 'idle');
  T.setAgent('agent-2', 'idle');
  await pagePost(T.server, T.id, '@w1 one more thing');
  await pagePost(T.server, T.id, 'thanks, one question');
  assert.ok(await until(() => T.calls('send').some((c) => c.args[1] === 'coord-1' && /one question/.test(c.prompt))));
  assert.equal(T.calls('send').filter((c) => c.args[1] === 'agent-2').length, 1);
});

test('status comes from Paseo, a gone agent is flagged for respawn, respawn replaces it and kill archives it', { timeout: 30000 }, async () => {
  const T = setup();
  T.C(['add', '--name', 'w1', '--brief', 'b']);
  T.C(['add', '--name', 'w2', '--brief', 'b']);
  T.as('w1', 'agent-2')(['join']);
  T.as('w2', 'agent-3')(['join']);
  T.setAgent('agent-3', 'idle');
  let st = T.C(['status']).out;
  assert.match(st, /^w1\s+worker\s+working/m);
  assert.match(st, /^w2\s+worker\s+waiting/m);

  // An archived agent reads as stopped; a mention to it brings a nudge to its owner after a minute.
  T.setAgent('agent-2', null);
  T.C(['post', '@w1 are you there?']);
  st = T.C(['status']).out;
  assert.match(st, /^w1\s+worker\s+stopped/m);
  assert.match(st, /revive each with `respawn --name <n>`: w1/);

  const r = T.C(['respawn', '--name', 'w1', '--provider', 'codex']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Respawned w1 as Paseo agent agent-\d+ \(codex, mode auto-review\)/);
  const fresh = T.members().w1.agent_id;
  assert.equal(fresh, 'agent-4');
  assert.deepEqual([T.members().w1.provider, T.members().w1.mode, T.members().w1.thinking], ['codex', 'auto-review', null], 'claude\'s mode is not carried to codex; codex gets its unattended one');
  assert.match(T.as('w1', fresh)(['join']).out, /fresh instance of w1/);

  // A failed respawn changes nothing: w2 keeps its settings and its running agent, and a plain retry works.
  fs.writeFileSync(path.join(T.fake, 'fail-run'), '');
  assert.notEqual(T.C(['respawn', '--name', 'w2', '--mode', 'plan']).code, 0);
  fs.rmSync(path.join(T.fake, 'fail-run'));
  assert.equal(T.members().w2.agent_id, 'agent-3');
  assert.equal(T.members().w2.mode, 'auto');
  assert.equal(T.agents()['agent-3'], 'idle');
  assert.equal(T.C(['respawn', '--name', 'w2']).code, 0);
  assert.equal(T.agents()['agent-3'], undefined, 'the old agent is archived once the new one exists');
  const w2 = T.members().w2.agent_id;

  const k = T.C(['kill', '--name', 'w2']);
  assert.match(k.out, new RegExp(`archived its Paseo agent ${w2}`));
  assert.equal(T.agents()[w2], undefined);
  assert.equal(T.agents()[fresh], 'running', 'killing w2 leaves w1\'s agent alone');
  assert.match(T.as('w2', w2)(['post', 'hello']).out, /removed from the swarm/);
});

test('a member stuck on a Paseo permission prompt reads as blocked, and the user hears about it once', { timeout: 30000 }, async () => {
  const T = setup();
  assert.equal(T.C(['add', '--name', 'v', '--provider', 'codex', '--mode', 'auto', '--brief', 'verify things']).code, 0);
  T.as('v', 'agent-2')(['join']);
  // Paseo's `ls` still says running; only `permit ls` shows the prompt (shape taken from the real CLI).
  const permit = { id: 'permission-exec-1', agentId: 'agent-2', agentShortId: 'agent-2', name: 'CodexBash', description: 'Do you want to allow `touch ~/x` to run outside the sandbox?' };
  fs.writeFileSync(path.join(T.fake, 'permits.json'), JSON.stringify([permit]));
  const st = T.C(['status']).out;
  assert.match(st, /^v\s+worker\s+blocked/m);
  assert.match(st, /Blocked on a Paseo permission prompt only the user can answer \(in Paseo\): v \(Do you want to allow/);

  const board = () => fs.readFileSync(path.join(T.root, T.id, 'board.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const reports = () => board().filter((x) => x.kind === 'permission');
  assert.ok(await until(() => reports().length === 1), 'the monitor reports the prompt');
  const x = reports()[0];
  assert.deepEqual([x.agent, x.about, x.to], ['monitor', 'v', ['user']]);
  assert.match(x.text, /^@user \[needs-you\] v is stuck on a Paseo permission prompt: Do you want to allow `touch ~\/x`/);
  await sleep(1500);
  assert.equal(reports().length, 1, 'one report per prompt, not one per tick');

  // The overview lists it as v's ask, so it shows in Waiting on you, until v posts again.
  const api = async () => (await fetch(`http://127.0.0.1:${T.server.port}/api/swarm?swarm=${T.id}`, { headers: { 'X-Swarm-Token': T.server.token } })).json();
  let d = await api();
  assert.deepEqual(d.summary.asks.map((a) => [a.agent, a.seq]), [['v', x.seq]]);
  assert.equal(d.members.find((m) => m.name === 'v').status, 'blocked');
  fs.writeFileSync(path.join(T.fake, 'permits.json'), '[]');
  assert.equal(T.as('v', 'agent-2')(['post', '@coordinator [done] verified']).code, 0);
  assert.ok(await until(() => T.C(['status']).out.match(/^v\s+worker\s+working/m)));
  d = await api();
  assert.deepEqual(d.summary.asks, []);
});

test('a kill while add or respawn is still in paseo run archives the agent that run creates', () => {
  const T = setup();
  const onRun = (name) => fs.writeFileSync(path.join(T.fake, 'on-run'), `'${process.execPath}' '${CLI}' --swarm ${T.id} --as coordinator kill --name ${name}`);
  onRun('late');
  const r = T.C(['add', '--name', 'late', '--brief', 'b']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /late was killed while its Paseo agent was spawning; archived its Paseo agent agent-2/);
  assert.equal(T.agents()['agent-2'], undefined);
  assert.equal(T.members().late.agent_id, undefined);

  fs.rmSync(path.join(T.fake, 'on-run'));
  assert.equal(T.C(['add', '--name', 'w1', '--brief', 'b']).code, 0);
  onRun('w1');
  assert.match(T.C(['respawn', '--name', 'w1']).out, /w1 was killed while its Paseo agent was spawning; archived its Paseo agent agent-4/);
  assert.deepEqual(Object.keys(T.agents()), ['coord-1']);
  assert.equal(T.members().w1.agent_id, 'agent-3');

  // `paseo ls` may not list an agent run just created; it is archived all the same.
  onRun('late2');
  fs.writeFileSync(path.join(T.fake, 'hide-ls'), 'agent-5');
  assert.match(T.C(['add', '--name', 'late2', '--brief', 'b']).out, /archived its Paseo agent agent-5/);
  assert.deepEqual(Object.keys(T.agents()), ['coord-1']);
});

test('a failed add that reopens a finished swarm still starts the server', { timeout: 30000 }, async () => {
  const T = setup();
  T.C(['post', '[done] all finished']);
  process.kill(T.server.pid);
  assert.ok(await until(() => { try { process.kill(T.server.pid, 0); return false; } catch { return true; } }));
  fs.writeFileSync(path.join(T.fake, 'fail-run'), '');
  assert.notEqual(T.C(['add', '--name', 'w1', '--brief', 'b']).code, 0);
  const s = JSON.parse(fs.readFileSync(path.join(T.root, 'server.json'), 'utf8'));
  servers.push(s.pid);
  assert.notEqual(s.pid, T.server.pid);
  process.kill(s.pid, 0);
});

test('member wrappers carry PSWARM_ROOT, and a --wake any join lists every post it would be woken for', () => {
  const T = setup();
  assert.equal(T.C(['add', '--name', 'w1', '--wake', 'any', '--brief', 'b1']).code, 0);
  assert.equal(T.C(['add', '--name', 'w2', '--brief', 'b2']).code, 0);
  T.C(['post', 'general note for everyone']);
  T.C(['post', '@w1 direct']);
  const env = { ...process.env };
  delete env.PSWARM_ROOT;
  const out = execFileSync(path.join(T.root, T.id, 'bin', 'w1'), ['join'], { env: { ...env, PASEO_AGENT_ID: 'agent-2' }, encoding: 'utf8' });
  const since = out.split('Posts for you since the brief:')[1];
  assert.ok(since, out);
  assert.match(since, /general note for everyone/);
  assert.match(since, /direct/);
  assert.doesNotMatch(since, /b2/, 'another member\'s brief is not for it');
});

test('overlapping respawns run one at a time, and a kill after the new agent joined archives old and new', () => {
  const T = setup();
  assert.equal(T.C(['add', '--name', 'w', '--brief', 'b']).code, 0);
  T.as('w', 'agent-2')(['join']);
  const cli = `'${process.execPath}' '${CLI}' --swarm ${T.id}`;
  fs.writeFileSync(path.join(T.fake, 'on-run'), `mv "$FAKE_PASEO_DIR/on-run" "$FAKE_PASEO_DIR/used"; ${cli} --as coordinator respawn --name w > "$FAKE_PASEO_DIR/second.txt" 2>&1 || true`);
  assert.equal(T.C(['respawn', '--name', 'w']).code, 0);
  assert.match(fs.readFileSync(path.join(T.fake, 'second.txt'), 'utf8'), /w is already being spawned/);
  assert.deepEqual(Object.keys(T.agents()), ['coord-1', 'agent-3']);
  assert.equal(T.members().w.agent_id, 'agent-3');
  assert.equal(T.members().w.spawning, undefined);

  // The new agent joins (taking the name over) and the member is killed, all before run returns.
  fs.writeFileSync(path.join(T.fake, 'on-run'), `PASEO_AGENT_ID=agent-4 ${cli} --as w join && ${cli} --as coordinator kill --name w`);
  assert.match(T.C(['respawn', '--name', 'w']).out, /w was killed while its Paseo agent was spawning/);
  assert.deepEqual(Object.keys(T.agents()), ['coord-1']);
});

test('a kill during an add that then fails keeps the killed record', () => {
  const T = setup();
  fs.writeFileSync(path.join(T.fake, 'on-run'), `'${process.execPath}' '${CLI}' --swarm ${T.id} --as coordinator kill --name w`);
  fs.writeFileSync(path.join(T.fake, 'fail-run'), '');
  assert.notEqual(T.C(['add', '--name', 'w', '--brief', 'b']).code, 0);
  assert.equal(T.members().w?.killed, true);
  assert.match(T.C(['add', '--name', 'w', '--brief', 'b']).out, /killed names cannot be reused/);
});

test('a server that cannot start during a reopening add rolls the add back', { timeout: 30000 }, async () => {
  const T = setup();
  T.C(['post', '[done] finished']);
  process.kill(T.server.pid);
  assert.ok(await until(() => { try { process.kill(T.server.pid, 0); return false; } catch { return true; } }));
  fs.renameSync(path.join(T.root, 'server.log'), path.join(T.root, 'old.log'));
  fs.mkdirSync(path.join(T.root, 'server.log'));
  assert.notEqual(T.C(['add', '--name', 'w', '--brief', 'b']).code, 0);
  assert.equal(T.members().w, undefined);
  assert.equal(T.calls('run').length, 0);
  fs.rmdirSync(path.join(T.root, 'server.log'));
  assert.equal(T.C(['add', '--name', 'w', '--brief', 'b']).code, 0, 'the retry is not refused');
  const s = JSON.parse(fs.readFileSync(path.join(T.root, 'server.json'), 'utf8'));
  servers.push(s.pid);
  assert.notEqual(s.pid, T.server.pid, 'the retry, which no longer reopens, still starts the server');
  process.kill(s.pid, 0);
});

test('an add keeps a healthy server of the same root, even one from another install', () => {
  const T = setup();
  const alt = path.join(mkdtemp('pswarm-install-'), 'pswarm.mjs');
  fs.writeFileSync(alt, `${fs.readFileSync(CLI, 'utf8')}\n// another install\n`);
  const env = { ...process.env, PSWARM_ROOT: T.root, PASEO_CLI: path.join(T.fake, 'paseo'), FAKE_PASEO_DIR: T.fake, PASEO_AGENT_ID: 'coord-1' };
  execFileSync(process.execPath, [alt, '--swarm', T.id, '--as', 'coordinator', 'add', '--name', 'w', '--brief', 'b'], { env });
  const s = JSON.parse(fs.readFileSync(path.join(T.root, 'server.json'), 'utf8'));
  if (s.pid !== T.server.pid) servers.push(s.pid);
  assert.equal(s.pid, T.server.pid);
});

test('branch cleanup and respawn need proof of the member\'s own workspace', () => {
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();
  const repo = mkdtemp('pswarm-repo-');
  g(repo, 'init', '-q', '-b', 'feature');
  g(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base');
  const T = setup({ cwd: repo });
  const branch = (n) => `pswarm-${T.id.slice(-4)}-${n}`;

  // Another actor creates the branch after the preflight: run fails without creating a workspace, and the branch stays.
  fs.writeFileSync(path.join(T.fake, 'on-run'), `git -C '${repo}' branch '${branch('x')}'`);
  assert.notEqual(T.C(['add', '--name', 'x', '--workspace', 'branch', '--brief', 'b']).code, 0);
  assert.equal(T.calls('workspace').length, 0);
  assert.equal(g(repo, 'branch', '--list', branch('x')), branch('x'));
  fs.rmSync(path.join(T.fake, 'on-run'));

  // A worktree list that cannot be read counts as checked out: the archive may have kept the worktree.
  const wtY = path.join(mkdtemp('pswarm-wt-'), 'y');
  fs.writeFileSync(path.join(T.fake, 'worktree-dir'), wtY);
  fs.writeFileSync(path.join(T.fake, 'fail-run'), '');
  const gitBin = mkdtemp('pswarm-git-');
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(gitBin, 'git'), `#!/bin/sh\ncase "$*" in *"worktree list"*) exit 1 ;; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${gitBin}:${process.env.PATH}`, PSWARM_ROOT: T.root, PASEO_CLI: path.join(T.fake, 'paseo'), FAKE_PASEO_DIR: T.fake, PASEO_AGENT_ID: 'coord-1' };
  assert.throws(() => execFileSync(process.execPath, [CLI, '--swarm', T.id, '--as', 'coordinator', 'add', '--name', 'y', '--workspace', 'branch', '--brief', 'b'], { env, stdio: 'pipe' }), /Left behind: branch/);
  assert.equal(g(repo, 'branch', '--list', branch('y')).replace(/^[+*]\s*/, ''), branch('y'), 'the checked-out branch is kept');
  fs.rmSync(path.join(T.fake, 'fail-run'));
  fs.rmSync(path.join(T.fake, 'worktree-dir'));

  // The workspace id lookup fails at add; respawn finds the workspace at the worktree the join recorded.
  fs.writeFileSync(path.join(T.fake, 'fail-ls'), '');
  assert.equal(T.C(['add', '--name', 'w', '--workspace', 'branch', '--brief', 'b']).code, 0);
  fs.rmSync(path.join(T.fake, 'fail-ls'));
  assert.equal(T.members().w.workspace_id, null);
  const wt = path.join(mkdtemp('pswarm-wt-'), 'w');
  g(repo, 'worktree', 'add', '-q', wt, branch('w'));
  T.as('w', 'agent-3')(['join'], { dir: wt });
  const refused = T.C(['respawn', '--name', 'w']);
  assert.match(refused.out, /cannot find w's own workspace/);
  assert.equal(T.calls('run').length, 3, 'no agent spawned into the shared copy');
  fs.writeFileSync(path.join(T.fake, 'workspaces.json'), JSON.stringify([{ workspaceId: 'wks_w', cwd: fs.realpathSync(wt) }]));
  assert.equal(T.C(['respawn', '--name', 'w']).code, 0);
  const args = T.calls('run').at(-1).args;
  assert.equal(args[args.indexOf('--workspace') + 1], 'wks_w');
  assert.ok(!args.includes('--cwd'));
});
