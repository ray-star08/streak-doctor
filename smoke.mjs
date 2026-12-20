// Smoke test: fixture repo di temp dir — tidak menyentuh repo asli.
// Kasus yang diuji: lock basi (deteksi + auto-fix), commit belum push, MCP streak_status.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'streak-doctor-'));
const reposDir = path.join(tmp, 'repos');
const dataDir = path.join(tmp, 'data');
fs.mkdirSync(reposDir);
fs.mkdirSync(dataDir);
fs.writeFileSync(path.join(dataDir, 'disk.jsonl'), '{"ts":"now"}\n');

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
function makeRepo(name) {
  const dir = path.join(reposDir, name);
  fs.mkdirSync(dir);
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' });
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '--quiet', '-m', 'init');
  return dir;
}

const repoA = makeRepo('repo-a'); // punya remote, 1 commit belum push
execFileSync('git', ['init', '--bare', path.join(tmp, 'remote-a.git')], { stdio: 'ignore' });
git(repoA, 'remote', 'add', 'origin', path.join(tmp, 'remote-a.git'));
git(repoA, 'push', '--quiet', '-u', 'origin', 'main');
fs.writeFileSync(path.join(repoA, 'b.txt'), 'b\n');
git(repoA, 'add', '.');
git(repoA, 'commit', '--quiet', '-m', 'belum dipush');

const repoB = makeRepo('repo-b'); // punya index.lock basi
const lock = path.join(repoB, '.git', 'index.lock');
fs.writeFileSync(lock, '');
const old = new Date(Date.now() - 3600000);
fs.utimesSync(lock, old, old);

// env harus di-set SEBELUM import (dibaca saat module load).
const env = {
  ...process.env,
  STREAK_DOCTOR_REPOS_DIR: reposDir,
  STREAK_DOCTOR_DATA_DIR: dataDir,
  STREAK_DOCTOR_STATE: path.join(tmp, 'incidents.jsonl'),
  STREAK_DOCTOR_EXTRA_REPOS: '',
  STREAK_DOCTOR_NO_TOAST: '1'
};
Object.assign(process.env, env);

const mod = await import(`${new URL('./index.js', import.meta.url).href}?smoke`);

const found = await mod.checkStaleLocks(false);
assert.ok(found.some((i) => i.detail.includes('repo-b')), 'lock basi repo-b harus terdeteksi');
assert.ok(fs.existsSync(lock), 'tanpa --fix, lock tidak boleh dihapus');
console.log('deteksi lock basi ok');

const fixed = await mod.checkStaleLocks(true);
assert.ok(fixed.some((i) => i.fixed), 'lock basi harus di-fix dengan --fix');
assert.ok(!fs.existsSync(lock), 'lock harus terhapus setelah --fix');
console.log('auto-fix lock basi ok');

const unpushed = await mod.checkUnpushed();
assert.ok(unpushed.some((i) => i.detail.includes('repo-a')), 'commit belum push di repo-a harus terdeteksi');
console.log('deteksi commit belum push ok');

const identity = await mod.checkIdentity();
const realEmail = execFileSync('git', ['config', '--global', '--get', 'user.email'], { encoding: 'utf8' }).trim();
assert.equal(identity.length, realEmail === 'raytraiblaze@gmail.com' ? 0 : 1, 'identity check harus konsisten dengan config global');
console.log('cek identitas ok');

// Toast dedup: insiden identik dalam 6 jam terakhir tidak di-toast ulang.
fs.writeFileSync(env.STREAK_DOCTOR_STATE, JSON.stringify({ ts: new Date().toISOString(), check: 'x', detail: 'y' }) + '\n');
const baseline = mod.toastBaseline();
assert.ok(baseline.has(mod.toastKey({ check: 'x', detail: 'y' })), 'insiden baru harus masuk baseline');
const fresh = [{ check: 'x', detail: 'y' }, { check: 'x', detail: 'z' }].filter((i) => !baseline.has(mod.toastKey(i)));
assert.equal(fresh.length, 1, 'insiden identik harus tersaring, yang baru lolos');
console.log('dedup toast ok');

// MCP end-to-end: spawn server sungguhan dengan env fixture.
// Tanam ulang lock basi: streak_status harus mendeteksi TANPA menghapus (read-only).
fs.writeFileSync(lock, '');
fs.utimesSync(lock, old, old);
const transport = new StdioClientTransport({ command: process.execPath, args: ['index.js', 'serve'], cwd: import.meta.dirname, env, stderr: 'inherit' });
const client = new Client({ name: 'streak-doctor-smoke', version: '0.1.0' });
await client.connect(transport);
const { tools } = await client.listTools();
assert.deepEqual(tools.map((t) => t.name).sort(), ['streak_doctor', 'streak_status']);
const status = (await client.callTool({ name: 'streak_status', arguments: {} })).content[0].text;
assert.match(status, /commit hari ini: \d+/);
assert.match(status, /repo-a: 1 commit belum di-push/);
assert.match(status, /index\.lock basi \d+ mnt di repo-b/);
assert.ok(fs.existsSync(lock), 'streak_status harus read-only: lock tidak boleh dihapus');
await client.close();
console.log('MCP streak_status ok');
console.log(status);
console.log('SMOKE OK');

fs.rmSync(tmp, { recursive: true, force: true });
