# Release and capability status

Status recorded 2026-12-09. The npm version badge and GitHub Releases show the current published stable package; source on main can be newer.

| Channel | Version | Availability |
|---|---|---|
| Published stable | 0.21.20 | `npm install -g nlm-memory`; [release](https://github.com/pbmagnet4/nlm-memory/releases/tag/v0.21.20). |
| Source version | 0.21.21-rc.12 | `npm view nlm-memory dist-tags` lists what is available; `npm install -g nlm-memory@next` opts into the prerelease track. Not a stable-channel upgrade. |

## Changes in the prerelease

- Ingest runs with bounded concurrency and avoids long daemon stalls. A single SQLite writer reduces database lock errors.
- Recall and health reads run off the main event loop, improving responsiveness during background work.
- OpenCode ingestion supports the current session schema, and transient source read failures are retried.
- Backup retention supports off-disk copies with timeouts. Configure ingest and classifier concurrency with `NLM_INGEST_CONCURRENCY` and `NLM_CLASSIFY_MAX_INFLIGHT`; backup settings are documented in the configuration reference.
- The new `nlm stalls` command helps diagnose responsiveness issues. SQLite uses better-sqlite3 13.2.0, and PostgreSQL migration checks have been repaired in CI.

## Upgrades and downgrades

Source builds include new database migrations. Back up the database and configuration before trying them. A downgrade after applying property associations must restore the matching pre-upgrade database/configuration as well as the old binary: an older writer does not understand the new attribution boundaries.

Ordinary stable installation instructions remain on the [README](../README.md#install). Trying the synthetic demo does not migrate your real database. See [properties](properties.md) for configuration and correction semantics.

## Release channels

The release workflow validates that the tag matches package.json. Prerelease versions publish to npm `next` and are marked prerelease/non-latest on GitHub; stable versions publish to npm `latest`. A prerelease must not move the stable dist-tag.

Publication verified 2026-10-27: npm `next` resolves to 0.21.21-rc.1 and `latest` remains 0.21.20. The release is marked prerelease/non-latest on GitHub. The published tarball passed registry SHA-512 verification and an isolated installed-artifact smoke check using fictional data. Engineering gates passed 3,367 tests (three opt-in skips), typecheck, build, packed-plugin validation and independent review. These are release checks, not a new answer-quality measurement.
