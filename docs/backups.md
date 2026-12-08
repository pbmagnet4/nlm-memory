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

## Retention policy (T3201)

`~/.nlm` keeps the live DB plus the last 3 nightly snapshots locally.
`nlm backup` and the scheduled job enforce the rest of the policy
themselves:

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
  re-verifies the newest target copy first and refuses on failure. A missing
  target parent means the volume is not mounted: the run fails soft without
  creating directories on the root volume. No target is configured in this
  repo — set the env value to the mounted path rather than inventing one;
  same-disk snapshots protect against bad migrations, not disk loss.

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
