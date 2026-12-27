# ListenVault

ListenVault keeps your Spotify listening history on your own machine. You import the Extended Streaming History export that Spotify emails you, then browse it in a local web app: a searchable timeline, rankings, charts, comparisons and recaps, each timeline row traceable to the file and record it came from. It has no paid tier, ads, AI dependency or behavioral tracking. It was built on Windows and its layout was checked at iPhone viewport size. Keep the original export files: they remain your recovery source.

![The ListenVault overview in the dark theme: listening time, play counts, a listening-over-time chart, a 24-hour listening clock and most-played tracks](docs/screenshots/overview.png)

<details>
<summary>More screenshots: phone width, recap image</summary>

![The overview at phone width in the light theme](docs/screenshots/overview-phone.png)
![A downloadable recap image with total minutes and top tracks](docs/screenshots/recap.png)

</details>

The screenshots show 2,500 synthetic listening events from the browser test (`scripts/fixture.ts`): "Synthetic track 1" and so on, not anyone's real history.

## Tested limits

- **A long history.** The tests import 200,000 plays, work out every figure and import the same file again. GitHub's Linux machine did all of that in 27 seconds. On a desktop with an Intel i7-4770K from 2013 that was doing other work too, the import alone took 36 to 103 seconds, with less than 170 MB of memory. Importing the same file again adds nothing. The slow part is the overview: working out every figure for all 200,000 took 7 to 18 seconds on that desktop.
- **A restore that gets killed.** The tests stop a restore at 27 different points. Your data ends up as the complete old copy or the complete new one, never a mix of the two.

Repeat the first with `npx vitest run tests/engine.test.ts -t "200,000"`, which writes its figures to `evidence/large-history.json`. The second is in `tests/restore-phase2.test.ts` and runs on GitHub for every pull request.

## Run it

Requires **Node 24.16 or newer** (it uses Node's built-in SQLite), npm and about 1 GiB of free disk space before adding history.

macOS or Linux:

```sh
git clone https://github.com/Zacharon/listen-vault.git
cd listen-vault
npm ci
cp .env.example .env
npm run build
npm start
```

Windows PowerShell:

```powershell
git clone https://github.com/Zacharon/listen-vault.git
Set-Location listen-vault
npm ci
Copy-Item .env.example .env
npm run build
npm start
```

The npm scripts use no shell-specific commands, so they are the same on every system. The app was built and used on Windows. For every pull request, GitHub installs it on Linux, runs the tests, builds it and opens it in a browser. macOS is untested.

Open **http://127.0.0.1:3000** and select **Open local vault**. This passwordless option is restricted to loopback. Set LOCAL_PASSPHRASE in .env to require a private passphrase locally too. Do not use localhost; the app validates the exact configured host. `npm run dev` runs Next development mode; production mode uses less memory. All writes stay in this project’s data folder. No deployment is configured; it runs on your own machine.

## Import and explore

Request **Extended Streaming History** in [Spotify privacy settings](https://www.spotify.com/account/privacy/), confirm the email, then use Import Center to select the ZIP or several JSON files. Spotify may take up to 30 days to prepare it. Supported ZIP names: endsong*.json, Streaming_History_Audio*.json, Streaming_History_Video*.json, StreamingHistory*.json. Standalone JSON accepts the same top-level object-array formats independent of filename.

Each import is atomic: no partially imported events appear in views. Cancel while validation is running to roll it back. Reimports add provenance for matching records without increasing counts. Records match when their time, track and length agree, even if the album name or playback flags changed. Repeated matching records within one source file remain distinct via an occurrence ordinal; overlapping files retain the maximum observed multiplicity. This cannot establish whether two matching records from disjoint files represent different real listens. Legacy minute-precision exports cannot be safely matched against extended exports; import one authoritative format where possible. Failures and interruptions leave a job receipt; retry original files with a new selection. Keep original archives since normalized CSV/JSON exports are data exploration downloads, not Spotify-format reimports.

Use the listening-window selector for preset dates, individual years or inclusive custom dates. Events are stored in UTC; configured IANA timezone controls day boundaries and DST. Total listening time is the sum of recorded durations, including short plays. Qualifying plays default to events ≥30 seconds; 0 counts every event. Explicit skipped flags form skip rates; unknown flags are excluded from that denominator. Music and podcasts can be filtered separately. Every timeline row opens file name, content hash and source row provenance.

Rankings are paginated and have no top-50/100 cutoff. Detail views contain all matching recorded events. Charts show listening clocks, calendar dates, daily/monthly trends, weekdays, devices, session estimates, yearly favorites, changing ranks, observed discovery, loyalty and forgotten favorites. Recaps download as PNG or SVG locally; nothing is sent or published. Compare independent dates and selected tracks/artists/albums. Settings customize theme, timezone, play rule, dashboard order/visibility, saved filters and default charts.

Missing dates never establish silence or completeness. Artist/album identity is name-based, not a verified canonical Spotify entity. Complete album membership, track durations, genres, moods, population listener rankings and compatibility are not inferred. No external artwork is fetched; original record-style artwork identifies rows without pretending to be album covers.

## Optional Spotify identity login

The app implements server-side **Authorization Code with PKCE**, CSRF state bound to a separate browser cookie, one-time expiring attempts, AES-256-GCM tokens, refresh and disconnect. Only `https://api.spotify.com/v1/me` is called, for identity. No recently-played, top-items or metadata calls exist.

1. Create an app in the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard), and choose Web API.
2. Register exactly `http://127.0.0.1:3000/api/auth/spotify/callback`.
3. Add your account to its allowlist. Current Development Mode requires a Premium app owner and supports up to five authenticated users.
4. Set SPOTIFY_CLIENT_ID in private .env. No client secret is required for PKCE. Restart.
5. Open the local vault, choose Settings → Continue with Spotify, and consent in Spotify. Imported history stays local and is not checked against your Spotify export username.
6. Settings displays the stable **account_id**. Put it in SPOTIFY_OWNER_ACCOUNT_ID and restart to permit Spotify sign-in from a new browser. Different Spotify accounts are refused; this is a single-owner MVP.

Basic identity fields do not require email or subscription scopes; the app requests no analytics scopes. Verify connection refreshes identity tokens if expired. Revoked/declined access produces a recovery message; use local analysis independently. Disconnect deletes local tokens, while Spotify's own account app-access settings control provider-side revocation. Logout ends only the current session. Do not put tokens or private files in screenshots, logs or Git.

Spotify sign-in is **ready for credentials**, tested against synthetic provider responses; a live account was not used. [Official PKCE](https://developer.spotify.com/documentation/web-api/tutorials/code-pkce-flow), [redirect requirements](https://developer.spotify.com/documentation/web-api/concepts/redirect_uri), [account identity](https://developer.spotify.com/documentation/web-api/reference/get-current-users-profile), [quota modes](https://developer.spotify.com/documentation/web-api/concepts/quota-modes).

## iPhone / private self-hosting

On the desktop, 127.0.0.1 points to that desktop. On iPhone it points to the phone. To reach this server from iPhone, supply a privately accessible **HTTPS** host through your own reverse proxy, set APP_ORIGIN to its exact origin, HOST to a listening address, LOCAL_PASSPHRASE to a long private value and SPOTIFY_REDIRECT_URI to that origin plus `/api/auth/spotify/callback`. Register the HTTPS callback in Spotify. Preserve the original Host header at the proxy. Secure cookies are enabled automatically for HTTPS. No proxy trust is assumed for client identity.

The layout was checked at iPhone-sized viewport; physical iPhone, network hosting and HTTPS OAuth are not yet verified. The web manifest supports adding the site to Home Screen. No service worker caches private history; the local server must be available for data browsing. Spotify itself can be offline during import analytics.

## Backup, restore and deletion

**Back up**

1. Wait until imports have finished.
2. Run `npm run backup`. It writes a consistent SQLite snapshot to `data/backups/<timestamp>/`, with a SHA-256 manifest and the generated encryption key if there is one.
3. Keep that folder somewhere safe. It holds your private listening data, settings, provenance, receipts and identity tokens. Your `.env` and passphrase are not copied, and if you set `TOKEN_ENCRYPTION_KEY` yourself, keep that key separately.

The CSV and JSON exports in the app are for exploring data elsewhere. They are not backups and cannot be re-imported as Spotify files.

**Restore**

1. Stop the server.
2. Run the restore. It first makes and verifies a backup of the current vault.

   ```sh
   npm run restore -- "data/backups/YOUR_BACKUP" --app-stopped-and-restore
   ```

3. Run `npm start`.

Restore refuses rather than guesses: a damaged backup, a missing or changed encryption key, or a running server all stop it with a message. Do not delete files to force it through; make a complete backup with `npm run backup` and fix the cause the message names.

**If a restore was interrupted**

The server will not start until you finish or undo it. With the same `DATA_DIR` and key settings, run one of:

```sh
npm run restore -- --resume --app-stopped-and-restore            # finish installing the backup
npm run restore -- --recover-original --app-stopped-and-restore  # put the original database and key back
```

If the backup was not fully staged when it stopped, only `--recover-original` is allowed.

**Deleting history**

Deletion requires an owner browser session, the current settings revision and exact typed confirmation. It removes imported events/provenance, keeps settings/account identity, and has no Undo. Backups and downloads remain until you remove them separately. SQLite deletion is logical; OS/disk secure erasure is not claimed.

<details>
<summary>How restore protects your data (details)</summary>

Restore verifies the standalone source snapshot (SHA-256 and SQLite integrity) and rejects source `-wal`, `-shm` or `-journal` sidecars. Do not remove these to force a restore: recreate a complete backup through `npm run backup`. The stopped destination is checkpointed through SQLite before its originals are preserved. A verified pre-restore backup is retained automatically.

DB and generated-key bytes are staged on the destination filesystem, checksum-bound to an append-only SQLite recovery receipt under `data/restore-operations/<id>/receipt.sqlite`, and checked again before installation. Per-file renames replace the DB and then the key; **this is not a multi-file atomic transaction**. Missing keys refuse when required. A keyless snapshot removes an obsolete destination generated key. New external-key backups record only the key fingerprint and require the same externally supplied `TOKEN_ENCRYPTION_KEY`; the secret itself is never backed up. Legacy keyless backups containing identity tokens cannot establish a key identity and refuse. Before checkpoint, backup or replacement, restore must decrypt every original stored token/OAuth field with the effective original configuration. Generated/external transitions and external-key changes that cannot prove that original identity are unsupported and refuse without creating a replacement receipt or pre-restore backup. Return to the original working configuration; do not substitute or remove keys to force a transition. Vaults with both an external configuration and a generated key are ambiguous and refuse backup/restore, even if the key bytes happen to match; the command does not infer the previous mode.

Version-2 recovery receipts bind **original** and **replacement** key modes/fingerprints independently; secret key bytes are never stored in receipts. Each recovery direction checks its own configuration before receipt or destination writes, and startup checks the completed direction before admission. Admitted external-key receipts continue to reject a changed external configuration. The pre-restore backup is created only after the original key is verified, so its key metadata describes the original snapshot. Version-1 recovery receipts lack this original identity and are refused unchanged, including admitted receipts; retain their operation directory/backups for owner diagnosis. There is no inferred identity, automatic metadata migration or bypass.

A separate SQLite lifecycle lock refuses restore while a server is active or idle and excludes simultaneous startup/restore/recovery. OS locks release on process death; no PID or stale heartbeat is trusted. Missing or corrupt lifecycle state refuses restore: start this version normally and stop it before retrying. Never delete lifecycle files to bypass refusal. Servers from older versions must be stopped before upgrading; they do not hold this lock. The lifecycle file stays with the destination and is never restored from a backup.

Incomplete staging allows only `--recover-original`, after verifying the unchanged destination. Later phases can finish the recorded pair or install the preserved originals. Both commands hold the lifecycle lock, reject unexpected destination bytes/sidecars and validate staged hashes. They never re-read the source backup. On first server start after completion, the exact pair is verified before the receipt records admission; recovery cannot overwrite subsequent application edits. Missing/corrupt receipts or damaged required stages refuse both startup and recovery: retain the entire operation directory and pre-restore backup, run the indicated owner recovery command to obtain the precise diagnostic, and resolve the damaged evidence before retrying. No delete-receipt or force option exists. File/receipt flushes and process-death tests do not certify hardware power-loss durability or network filesystems.

</details>

## Agent capability

Create a one-hour restricted token in Settings → Agent access. Send `Authorization: Bearer <private token>` to the documented API. Do not log it. Agents can query, import, customize and export through exactly the same handlers as humans. Restricted tokens cannot delete history, start consent, disconnect Spotify or mint tokens. Revoke all tokens in Settings. Full browser cookies are owner authority and must not be delegated when human-only boundaries are needed. Local host administrators can access the database and are outside this application boundary.

See [API contract](docs/CAPABILITIES.md), [completion and evidence](docs/VERIFICATION.md) and [policy/security assessment](docs/SECURITY_POLICY.md).

## Checks and architecture

```sh
npm run typecheck
npm test
npx playwright install chromium
npm run build
npm run test:browser
```

Synthetic fixtures and tests never need personal exports or Spotify credentials. `npm run fixture -- 5000` creates a clearly named synthetic file in data/fixtures; import it only in a disposable vault. Browser tests use a separate randomly named data directory and port 3017. 200,000-event tests run in disposable OS temp directories. ListenVault is developed in a private repository; this is the public copy. It holds the source, tests and docs, none of which contain private data. Recorded test evidence stayed in the private repository.

Next 16/React 19/TypeScript, local fonts, Recharts, Zod, Luxon, Express streaming multipart uploads, lazy ZIP reads and native Node SQLite. Explicit indexed SQL rather than ORM-generated ingestion makes provenance and all-or-nothing imports auditable and avoids a native dependency compilation step. A child process isolates imports from request processing; WAL readers see committed history only. Upload limit 512 MiB, JSON limit 512 MiB, total ZIP expansion 2 GiB, max 300 ZIP entries, expansion ratio 200, bounded per-record parsing. Limits protect resources rather than limiting statistical exploration; increase them deliberately for unusually large valid archives.

Future PostgreSQL/multiuser path: replace server/db.ts SQL adapter, convert integer row IDs to generated keys and SQLite upserts/window functions as needed, preserve user_id on every resource and query, migrate account/session ownership, use a durable job queue and shared encrypted key management, then repeat cross-user, concurrency, recovery and hosted tests. SQLite mode is single-owner and single-server. Friends, compatibility, other services, enrichment and live tracking are future modules and are not implemented. No cloud deployment occurred.

## License

[MIT](LICENSE).
