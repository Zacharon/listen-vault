# ListenVault
This is the independent personal, local-first ListenVault project. The private repository is for source review; do not deploy.
Keep changes in this folder. Do not read real history or Spotify credentials for tests.
All analytics must use imports exclusively. Live API analytics and metadata enrichment are disabled.
Node 24.16+ uses native SQLite; runtime schema is versioned in migrations/. Human and agent clients use the same authenticated HTTP API, never direct DB writes.
Run typecheck, test, build and test:browser after relevant runtime changes. Large-history test uses 200,000 synthetic events. Do not deploy, enable sync, or claim real account/device verification.
