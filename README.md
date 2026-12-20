# streak-doctor

Watchdog untuk pipeline commit harian di mesin ini. Dibikin setelah insiden nyata: satu `index.lock` basi membunuh streak 3 minggu tanpa ketahuan.

## Cek yang dijalankan

| Cek | Insiden | Auto-fix (`--fix`) |
|-----|---------|--------------------|
| `tasks` | Task Scheduler (`GitMaintenance`, `DailyLog06/11/16/21`) hasil terakhir non-zero (mis. di-kill `0xC000013A`) atau task hilang | Jalankan ulang task (satu kali) |
| `locks` | `index.lock` basi >10 menit di repo mana pun | Hapus lock |
| `freshness` | `daily-log/data/*.jsonl` terakhir >12 jam lalu | – |
| `unpushed` | Repo dengan commit lokal belum di-push | – (sengaja: push otomatis terlalu berisiko) |
| `identity` | `git config --global user.email` ≠ email akun GitHub → commit tidak dihitung | – |

## Pakai

```sh
node index.js          # laporan read-only
node index.js --fix    # laporan + perbaikan aman + toast untuk insiden baru (dedup 6 jam)
node index.js --json   # laporan sebagai JSON (bisa digabung: --fix --json)
node index.js serve    # MCP server (stdio)
```

MCP tool: `streak_status` (read-only) dan `streak_doctor` (dengan perbaikan) — agent bisa tanya "streak gue hari ini gimana".

## Jadwal

Task Scheduler `StreakDoctor`, tiap jam, jalan dari `run.ps1`. Insiden tercatat di `incidents.jsonl` (tidak di-track).

```
schtasks /Run /TN "StreakDoctor"
schtasks /Query /TN "StreakDoctor" /V
```

## Test

```sh
npm run smoke   # fixture repo di temp dir: lock basi, commit belum push, MCP
```

Test tidak menyentuh repo asli — `STREAK_DOCTOR_REPOS_DIR` / `STREAK_DOCTOR_DATA_DIR` menunjuk ke fixture.

## Repo tambahan di luar `source\repos`

Default ikut dipantau: `C:\Users\Gynda\git-maintenance` (via `STREAK_DOCTOR_EXTRA_REPOS`, pisah dengan `;`).
