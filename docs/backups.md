# Backups & restore

The worst case is a bad migration silently corrupting `~/.nlm/canonical.sqlite`.
Rolling daily snapshots make that recoverable.

## Commands

```
nlm backup [--retention <days>]   # write ~/.nlm/backups/canonical-YYYY-MM-DD.sqlite, enforce retention (default 3d)
nlm restore --list                # list available backup dates
nlm restore --from <YYYY-MM-DD>   # stage that snapshot for restore
nlm restart                       # apply the staged restore
```

`nlm backup` uses `VACUUM INTO` — a live-consistent, defragmented, single-file
snapshot safe to take while the daemon is ingesting. Snapshots older than the
retention window are pruned; today's is never pruned. The daemon's scheduled
job (`NLM_BACKUP_INTERVAL_HOURS`, default 24h) keeps the newest
`NLM_BACKUP_KEEP` snapshots (default 3, T3201).

## Retention policy (T3201, T3400 follow-up)

`~/.nlm` keeps the live DB plus the last 3 nightly snapshots locally.
`nlm backup` and the scheduled job enforce the rest of the policy
themselves. All deletions run one file at a time with an event-loop turn
between files (unlinks execute on the libuv threadpool), so a victim
burst never stalls the main thread — victim selection stays in the
`db-backup:finalize` / `db-backup:predeploy` timed slices, which only
cover the fast local reads and the rename.

- **Pre-deploy copies** (`canonical.sqlite.bak-<yyyymmdd>-<label>`, written
  by the deploy script): groups older than `NLM_PREDEPLOY_KEEP_DAYS`
  (default 7d) are deleted with their `-shm`/`-wal` sidecars; the newest
  group always survives, so at least one restorable copy remains. Fail
  closed: anything but a verified ok:true `backup-integrity.json` record
  — missing file, unreadable JSON, or a failed check — deletes nothing.
  Shrinking the recovery window on top of an unverified state is how
  a bad week becomes data loss. Every deletion is logged. The window is
  `NLM_PREDEPLOY_KEEP_DAYS` (default 7).
- **Weekly off-disk copy**: when `NLM_BACKUP_WEEKLY_DIR` points at an
  off-disk target (e.g. `/Volumes/Promise RAID/Backups/MSM5/nlm`), the
  newest snapshot is copied at most once per 7 days — atomically (temp
  name at 0600, then rename after quick_check passes, so a half-written copy
  is never counted) — and the target keeps the newest `NLM_BACKUP_WEEKLY_KEEP`
  (default 4) verified copies; older ones are deleted with a log line each.
  The target must be an absolute path outside the NLM data dir (never `/`
  or `$HOME` itself) that already exists as a directory on the mounted
  volume — the job never creates it, so a stale mount can never fill the
  root volume; create it once on the volume. Anything else is refused with
  no copy and no prune, and only exact snapshot names are ever counted or
  pruned. `nlm backup` treats retention as best-effort: a failure logs
  WARN and the written snapshot still stands.
  A failed copy or failed verification discards the temp, keeps every
  existing copy, and prunes nothing; pruning without a fresh verified copy
  re-verifies the newest target copy first and refuses on failure.
  T3400: every filesystem touch of the target runs in a child process,
  never on the daemon main thread. The child is SIGKILLed past its budget
  (60s for the inspect/listing phase, size-proportional for copy: base
  120s + 5 MiB/s up to 15 min), logs one ERROR naming the path, and the
  daemon keeps serving. A worker thread is NOT enough isolation here:
  `worker.terminate()` hangs when the thread is parked in a blocking
  `open()`, proven with a FIFO in `tests/unit/core/storage/offdisk-isolation.test.ts`.

## External volumes and macOS privacy (TCC) — read before re-enabling

RC15 (2026-12-08): the daemon main thread parked ~24 min in
`fs.readdirSync → open()` on `/Volumes/Promise RAID/Backups/MSM5/nlm`;
no logs, every HTTP/MCP request got TCP resets. `ls` from a shell worked
the whole time. That combination — shell fine, daemon wedged — is the
signature of a TCC gate, not a dead disk.

- `/Volumes/*` is TCC-gated (service `SystemPolicyRemovableVolumes`):
  access needs the **Files & Folders → Removable Volumes** toggle or
  **Full Disk Access** for the *responsible* app identity — not just Unix
  permission bits. A shell works because Terminal holds a grant; that
  proves nothing about the daemon.
- TCC judges a launchd job as **the job's program**. The daemon runs
  Homebrew node, which is **ad-hoc signed** (`codesign -dv
  /opt/homebrew/bin/node` → `Signature=adhoc`), and ad-hoc signatures
  cannot persist TCC grants. With no GUI session to answer it, the
  consent prompt is never answered, so `open()` blocks indefinitely
  instead of failing fast.
- Re-enabling `NLM_BACKUP_WEEKLY_DIR` therefore needs one of: run node
  from a properly signed binary that holds the Removable Volumes (or
  Full Disk Access) grant, or an MDM/PPPC profile granting the job's
  program. Until then the var stays unset (current mitigation — do not
  re-enable blindly).
- References: headless-Mac TCC wedge mechanism
  ([laz.dev](https://laz.dev/for-agents/headless-mac-tcc-consent-prompt-wedge.html));
  daemonized-server TCC loss on reparenting
  ([herdr#390](https://github.com/herdrdev/herdr/issues/390));
  Removable Volumes vs Full Disk Access service names
  (`SystemPolicyRemovableVolumes`, `SystemPolicyAllFiles`);
  timeout-and-continue precedent for launchd restores from `/Volumes`
  (trusty-search warm-boot docs).
- Nothing in this repo changes system settings: no `tccutil`, no TCC.db
  writes, no prompt-clicking. Verify grants in System Settings → Privacy
  & Security, and confirm the daemon's binary identity with `codesign`
  before re-enabling.

## Environment

- `NLM_BACKUP=off` — disable the scheduled job.
- `NLM_BACKUP_INTERVAL_HOURS` — snapshot cadence (default 24).
- `NLM_BACKUP_KEEP` — nightly snapshots kept locally (default 3).
- `NLM_PREDEPLOY_KEEP_DAYS` — pre-deploy copy age-out (default 7).
- `NLM_BACKUP_WEEKLY_DIR` — off-disk weekly target dir (unset by default).
- `NLM_BACKUP_WEEKLY_KEEP` — verified copies kept off-disk (default 4).

`nlm restore` is non-destructive: it validates the snapshot (integrity check +
required tables), copies it to a pending slot, and the next `nlm restart`
promotes it while moving the current DB aside to `canonical.sqlite.pre-restore-<ts>`
(archived, not deleted). The dated backup itself is preserved (copied, not moved).

## Scheduling the daily backup

`nlm backup` is the command to schedule. It is not auto-installed (a launchd/cron
agent is host-specific); add one of the following.

**macOS (launchd)** — `~/Library/LaunchAgents/io.whtnxt.nlm-backup.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>io.whtnxt.nlm-backup</string>
  <key>ProgramArguments</key><array><string>nlm</string><string>backup</string></array>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>0</integer></dict>
</dict></plist>
```

`launchctl load ~/Library/LaunchAgents/io.whtnxt.nlm-backup.plist`

**Linux (cron)**:

```
0 3 * * * nlm backup >> ~/.nlm/logs/backup.log 2>&1
```

Postgres backend: use `pg_dump`; `nlm backup` covers the SQLite backend only.
