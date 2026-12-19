#!/usr/bin/env node
// streak-doctor: watchdog pipeline commit harian.
//   node index.js         → laporan (read-only)
//   node index.js --fix   → laporan + perbaikan aman (hapus index.lock basi, ulang task gagal) + toast
//   node index.js serve   → MCP server (tool: streak_status, streak_doctor)
// ponytail: satu file; pecah kalau sudah lewat ~5 check.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';

const REPOS_DIR = process.env.STREAK_DOCTOR_REPOS_DIR || 'C:\\Users\\Gynda\\source\\repos';
const DATA_DIR = process.env.STREAK_DOCTOR_DATA_DIR || path.join(REPOS_DIR, 'daily-log', 'data');
const EXPECTED_EMAIL = 'raytraiblaze@gmail.com';
const TASKS = ['GitMaintenance', 'DailyLog06', 'DailyLog11', 'DailyLog16', 'DailyLog21'];
const STALE_MINUTES = 10;
const FRESH_HOURS = 12;
const STATE_FILE = process.env.STREAK_DOCTOR_STATE || path.join(import.meta.dirname, 'incidents.jsonl');
const NO_TOAST = process.env.STREAK_DOCTOR_NO_TOAST === '1';

const b64utf16 = (s) => Buffer.from(s, 'utf16le').toString('base64');
const b64utf8 = (s) => Buffer.from(String(s), 'utf8').toString('base64');

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) =>
      resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
  });
}
const ps = (script) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', b64utf16(script)]);
const git = (...args) => run('git', args);

async function notify(title, message) {
  if (NO_TOAST) return;
  await ps(`
$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]
$null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime]
$title = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64utf8(title)}'))
$msg = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64utf8(message)}'))
$t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$texts = $t.GetElementsByTagName('text')
$null = $texts.Item(0).AppendChild($t.CreateTextNode($title))
$null = $texts.Item(1).AppendChild($t.CreateTextNode($msg))
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('streak-doctor').Show([Windows.UI.Notifications.ToastNotification]::new($t))`);
}

// ── checks ─────────────────────────────────────────────────────────────────

// Task yang gagal terakhir kali (exit non-zero di luar "belum pernah jalan"/"sedang jalan")
// → percobaan ulang satu kali saat --fix.
async function checkTasks(fix) {
  const incidents = [];
  const list = TASKS.map((n) => `'${n}'`).join(',');
  const { stdout } = await ps(`$out = foreach ($n in @(${list})) {
  $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue
  if (-not $t) { [pscustomobject]@{ name = $n; exists = $false }; continue }
  $i = $t | Get-ScheduledTaskInfo
  [pscustomobject]@{ name = $n; exists = $true; state = $t.State.ToString(); lastRun = $i.LastRunTime.ToString('s'); result = $i.LastTaskResult }
}
ConvertTo-Json -InputObject @($out) -Compress`);
  const parsed = JSON.parse(stdout || '[]');
  const tasks = Array.isArray(parsed) ? parsed : [parsed];
  for (const t of tasks) {
    if (!t || !t.exists) {
      incidents.push({ check: 'tasks', level: 'crit', detail: `task ${t?.name} tidak ada`, fixed: false });
      continue;
    }
    if (t.result === 0 || t.result === 267009 || t.result === 267011) continue;
    const detail = `task ${t.name} result ${t.result} (last run ${t.lastRun})`;
    if (fix && t.state !== 'Running') {
      await ps(`Start-ScheduledTask -TaskName '${t.name}'`);
      incidents.push({ check: 'tasks', level: 'warn', detail: detail + ' → dijalankan ulang', fixed: true });
    } else {
      incidents.push({ check: 'tasks', level: 'warn', detail, fixed: false });
    }
  }
  return incidents;
}

// index.lock basi = penyebab streak mati 3 minggu (kasus 26 Nov). Hapus kalau >10 menit.
async function checkStaleLocks(fix) {
  const incidents = [];
  let repoDirs = [];
  try {
    repoDirs = fs.readdirSync(REPOS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(REPOS_DIR, d.name, '.git')))
      .map((d) => path.join(REPOS_DIR, d.name));
  } catch { return incidents; }
  for (const repo of repoDirs) {
    const lock = path.join(repo, '.git', 'index.lock');
    if (!fs.existsSync(lock)) continue;
    const ageMin = (Date.now() - fs.statSync(lock).mtimeMs) / 60000;
    if (ageMin < STALE_MINUTES) continue;
    if (fix) {
      try { fs.rmSync(lock); incidents.push({ check: 'locks', level: 'warn', detail: `index.lock basi ${Math.round(ageMin)} mnt di ${path.basename(repo)} → dihapus`, fixed: true }); }
      catch (e) { incidents.push({ check: 'locks', level: 'crit', detail: `gagal hapus lock di ${path.basename(repo)}: ${e.message}`, fixed: false }); }
    } else {
      incidents.push({ check: 'locks', level: 'warn', detail: `index.lock basi ${Math.round(ageMin)} mnt di ${path.basename(repo)}`, fixed: false });
    }
  }
  return incidents;
}

// daily-log berhenti nulis = task mati diam-diam.
async function checkFreshness() {
  const incidents = [];
  try {
    const files = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(DATA_DIR, f));
    if (files.length === 0) {
      incidents.push({ check: 'freshness', level: 'crit', detail: `${DATA_DIR} tidak berisi data jsonl`, fixed: false });
      return incidents;
    }
    const newest = Math.max(...files.map((f) => fs.statSync(f).mtimeMs));
    const ageH = (Date.now() - newest) / 3600000;
    if (ageH > FRESH_HOURS) incidents.push({ check: 'freshness', level: 'crit', detail: `daily-log terakhir ${ageH.toFixed(1)} jam lalu (> ${FRESH_HOURS} jam)`, fixed: false });
  } catch {
    incidents.push({ check: 'freshness', level: 'crit', detail: `tidak bisa baca ${DATA_DIR}`, fixed: false });
  }
  return incidents;
}

// Commit lokal yang belum ke-push (hanya lapor; push otomatis terlalu berisiko).
async function checkUnpushed() {
  const incidents = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(REPOS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(REPOS_DIR, d.name, '.git')))
      .map((d) => ({ name: d.name, dir: path.join(REPOS_DIR, d.name) }));
  } catch { return incidents; }
  for (const r of dirs) {
    const up = await git('-C', r.dir, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}');
    if (up.code !== 0) continue;
    const { code, stdout } = await git('-C', r.dir, 'rev-list', '--count', '@{u}..HEAD');
    if (code === 0 && Number(stdout) > 0) incidents.push({ check: 'unpushed', level: 'warn', detail: `${r.name}: ${stdout.trim()} commit belum di-push`, fixed: false });
  }
  return incidents;
}

// Email author harus sama dengan akun GitHub, kalau tidak commit tidak dihitung.
async function checkIdentity() {
  const incidents = [];
  const { stdout } = await git('config', '--global', '--get', 'user.email');
  const email = stdout.trim();
  if (email !== EXPECTED_EMAIL) incidents.push({ check: 'identity', level: 'crit', detail: `git user.email = "${email}", harus "${EXPECTED_EMAIL}" supaya commit dihitung GitHub`, fixed: false });
  return incidents;
}

// Informasi: jumlah commit hari ini per repo (bukan insiden).
async function todayCounts() {
  const out = {};
  let dirs = [];
  try {
    dirs = fs.readdirSync(REPOS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(REPOS_DIR, d.name, '.git')))
      .map((d) => ({ name: d.name, dir: path.join(REPOS_DIR, d.name) }));
  } catch { return out; }
  for (const r of dirs) {
    const { code, stdout } = await git('-C', r.dir, 'log', '--since=midnight', '--pretty=oneline');
    if (code === 0) out[r.name] = stdout.trim() === '' ? 0 : stdout.trim().split('\n').length;
  }
  return out;
}

async function runChecks({ fix = false } = {}) {
  const incidents = [
    ...(await checkTasks(fix)),
    ...(await checkStaleLocks(fix)),
    ...(await checkFreshness()),
    ...(await checkUnpushed()),
    ...(await checkIdentity())
  ];
  const counts = await todayCounts();
  if (incidents.length > 0) {
    try {
      fs.appendFileSync(STATE_FILE, incidents.map((i) => JSON.stringify({ ts: new Date().toISOString(), ...i })).join('\n') + '\n');
    } catch { /* state file tidak wajib */ }
  }
  return { incidents, counts, total: Object.values(counts).reduce((a, b) => a + b, 0) };
}

function report({ incidents, counts, total }) {
  const lines = [];
  lines.push(`commit hari ini: ${total}`);
  for (const [repo, n] of Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 10)) lines.push(`  ${String(n).padStart(3)}  ${repo}`);
  if (incidents.length === 0) lines.push('tidak ada insiden.');
  else for (const i of incidents) lines.push(`[${i.level}] ${i.check}: ${i.detail}${i.fixed ? ' (fixed)' : ''}`);
  return lines.join('\n');
}

// ── mode ───────────────────────────────────────────────────────────────────

function createServer() {
  const server = new McpServer({ name: 'streak-doctor', version: '0.1.0' });
  server.registerTool('streak_status', {
    title: 'Streak status',
    description: 'Laporan read-only pipeline commit harian: jumlah commit hari ini per repo, task scheduler bermasalah, lock git basi, commit belum push, identitas git.',
    inputSchema: z.object({})
  }, async () => ({ content: [{ type: 'text', text: report(await runChecks({ fix: false })) }] }));
  server.registerTool('streak_doctor', {
    title: 'Streak doctor',
    description: 'Sama seperti streak_status tapi sekaligus melakukan perbaikan aman: hapus index.lock basi, ulang task scheduler yang gagal terakhir kali.',
    inputSchema: z.object({})
  }, async () => ({ content: [{ type: 'text', text: report(await runChecks({ fix: true })) }] }));
  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const mode = process.argv[2] ?? '';
  if (mode === 'serve') {
    serveStdio(createServer);
    console.error('streak-doctor running on stdio');
  } else {
    const result = await runChecks({ fix: mode === '--fix' });
    const text = report(result);
    console.log(text);
    if (mode === '--fix' && result.incidents.length > 0) {
      await notify('streak-doctor', result.incidents.map((i) => i.detail).join('; ').slice(0, 200));
    }
    if (mode === '--fix' && result.total === 0 && new Date().getHours() >= 20) {
      await notify('streak-doctor', 'Hari ini belum ada commit sama sekali.');
    }
  }
}

export { runChecks, report, checkStaleLocks, checkUnpushed, checkIdentity };
