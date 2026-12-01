# Restore safety decisions

## Lifecycle exclusion

An idle web server can retain the database without holding a write transaction. A separate SQLite exclusive lifecycle lock spans startup, idle operation and restore/recovery. OS-managed lock release handles crashes without trusting a PID or heartbeat age.

## Staging and admission

DB and key replacement is sequential, not multi-file atomic. Validate hash-bound immutable stages and preserved originals, record durable phases, then refuse startup while any replacement is incomplete or ambiguous. A completed pair is checked before admission; admitted state cannot be rolled back over newer app edits. Never delete receipts to bypass recovery.

## Direction-specific keys

Original and replacement key identities belong to different recovery directions. Prove original encrypted tokens and OAuth fields before effects; enforce the selected identity before recovery/admission. Unsupported transitions and version-1 receipts without that proof refuse rather than inventing an identity. Secrets are never stored in receipts.

## Original proof before effects

The old replacement environment could incorrectly label the original backup. Validate original key configuration before checkpoint/backup/receipt creation, preserve verified originals, and never copy unchecked source bytes after validation. Sidecar-bearing source snapshots refuse; destination checkpointing uses SQLite.

## Evidence scope

Bounded local independent reviews cover the frozen implementation. Packaging adds portable docs/comments and a fresh-checkout fixture-directory guard only; it does not add authority or declare repository/release approval. Real account/device/human acceptance remains NOT RUN.
