# ssAcademy Data Server

An independent app at `/ssacademy/` for importing, viewing, and administering collection exports from [skystream006/ssAcademy](https://github.com/skystream006/ssAcademy). It shares the portal's HTTPS hostname and accounts.

The database stores parsed values in SQLite tables, **not uploaded files or raw export JSON blobs**. The viewer can read a local JSON file, but only the parsed data is sent to the server. No Android source or device data is modified automatically.

The app icon is a 256 x 256 PNG resized without cropping from the [upstream Android launcher artwork](https://github.com/skystream006/ssAcademy/blob/0f603630936f58d2546448cbb5968a6bd989a997/app/src/main/res/drawable-nodpi/ic_launcher_artwork.png). The portal bundles it at `/icons/ssacademy.png`; the catalog, ssAcademy header/footer, and favicon share that local asset, without runtime requests to GitHub.

## Supported Data

The original collection contract was verified against upstream revision `0f603630936f58d2546448cbb5968a6bd989a997`, specifically `CollectionBackup` and `RewardBalance`. The sync payload additionally supports an optional settings snapshot shared with the Android client.

- Format `ssAcademy-collections`, version `1`.
- Exports contain reward balances and animation identifiers in `pokemons`. Sync snapshots can additionally contain whitelisted game, reward, and appearance preferences in `settings`. They do **not** contain practice history, reading progress/content, local names, Admin PIN/PIN-lock settings, portal credentials/device identity, debug logging, or app-update settings.
- Whole rewards must be integers from 0 to 715827881; fragments must be integers from 0 to 2. Missing balance fields default to zero.
- Supported rewards: `LOLLIPOP`, `ICE_CREAM`, `GUMMI_BEAR`, `RAMEN`, `BED_TIME`, `VIDEO_GAME`, `RESTAURANT`, `TOYS_1`, `TOYS_2`, `TOYS_3`, `GOOD_BEHAVIOR_POINT`.
- Animation identifiers are uppercase enum-name strings, up to 100 characters, containing letters, digits, and underscores. They are syntax-checked rather than tied to a copied artwork catalog, allowing future animation IDs within version 1. Duplicate identifiers are deduplicated.
- Export data is limited to 256 KiB and 2048 animation entries. Unsupported versions, unknown fields/reward types, and invalid balances are rejected before writes.
- `settings` is an optional flat object of supported preference keys with typed values (booleans, integers, enum strings, or string sets). Invalid/unknown settings and secrets are rejected. Keys and sets are normalized for stable deduplication; settings participate in the snapshot checksum.
- An absent `settings` field means a legacy collection-only snapshot and must not reset local settings. An explicit empty object means the app's default settings with no saved overrides.

## View and Edit

Open **ssAcademy** from the portal. **Collections** provides search, source filters, pagination, reward details, and animation IDs. **Import data** accepts pasted JSON or a locally selected JSON file, plus a source label such as `Learning tablet`.

**Appearance settings** in the header offers the portal's seven color themes and Light, Dark, and System modes. Both apps use the same palettes and browser-local preference, with changes synchronized across open tabs. **Reset appearance** restores Green and System without changing other portal preferences.

Members can view and delete their own imports. Administrators always see all owners' records, can open or delete any collection, and choose **Edit values** to change whole/fragment balances and animation IDs. Source labels, owners, schema versions, and original import metadata are not editable. The list shows **Last edited**, using the import date for records that have not changed; administrative edits and changed device syncs update this timestamp.

Import details display **Synced app settings** when present. Settings travel in the same owned upload/download as collections, including settings-only snapshots. Changes to supported Android preferences queue a sync; replacing a downloaded snapshot restores its settings, while merging collections preserves the device's local settings. Collection-only files and legacy server snapshots preserve local settings. The portal's reward/animation editor preserves saved settings; the settings table itself is read-only.

**View revision** in import details switches between the current record and retained previous values, including reward balances, animation IDs, settings, timestamps, and checksums. Historical revisions are read-only; select the current revision to edit or delete the import. Owners and administrators have the same viewing permissions as for the current record. Previous values are captured transactionally before each changed administrative edit or device sync, stored as normalized SQLite rows, and retained for seven days after replacement. Revisions replaced before this feature was installed cannot be reconstructed from checksum-only audit metadata. No automatic undo is provided.

Edits are transactional and revision-checked. Stale forms receive HTTP 409 instead of overwriting newer changes. The latest record for each owner/source is never removed by retention cleanup, regardless of age. Latest means the newest import date, with import ID breaking ties, matching device sync selection. Older snapshots are kept for seven days from their last changed edit, or their import date if unchanged. Expired older records and all their child rows are deleted daily at 03:00 by ssPortal's operations scheduler in the portal's local timezone, as well as on ssAcademy startup and when records are read, listed, imported, or edited. Reads, identical sync retries, duplicate uploads, and no-op edits do not extend retention. Expired older record IDs return HTTP 404. Revision/checksum audit entries expire seven days after each change, including for the retained latest record, without resetting its revision number.

Browser sessions can use `GET /ssacademy/api/imports/:id/revisions` to list available revisions (newest first, including the current revision) and `GET /ssacademy/api/imports/:id/revisions/:revision` to retrieve an `{ "import": ... }` detail response for one revision. Missing, expired, or uncaptured revisions return HTTP 404; invalid revision numbers return HTTP 400. Responses use `Cache-Control: no-store`. Device tokens cannot access these history endpoints; their existing current-record download remains unchanged.

Manual browser imports remain snapshots: re-uploading the same original data with the same source label and owner returns the existing retained record and preserves administrative corrections; different data creates another snapshot. Device-token syncs instead replace the latest record for the same owner and source label, preserving its ID and original import metadata. Changed syncs increment the revision and record checksum audit metadata; identical current-data retries do not change the record. Incoming sync values overwrite administrative corrections. Missing settings preserve saved settings; explicit `{}` resets them to defaults. Older historical snapshots are subject to seven-day retention; the latest is always preserved. Different owners or source labels remain separate. Edits affect this server only; there is no automatic sync back to Android.

## App Approval and Sync Tokens

The mobile app supplies a `student` and a persistent `fingerprintToken` to identify its registration. Neither value authenticates syncs. An administrator opens **ssAcademy > Sync Tokens** to view the **App approvals** queue, filter registrations, and approve, revoke, or delete an app. Members cannot open or administer this page.

The student is a display name; a portal account is **not required** to register or approve an app token. Registration does not create a portal account. Only a signed-in portal administrator can approve tokens. Compare the requesting app's fingerprint ID with the queue before granting access. The public fingerprint ID is the first 16 lowercase hexadecimal characters of SHA-256 over the exact UTF-8 token string; it is not the credential.

`fingerprintToken` is a stable per-installation **identifier**, reused with the student name for registration retries and status checks. It must remain **private**: possession of the student/identifier pair authorizes the one-time delivery of a new bearer secret. Generate at least 32 random bytes and encode them as hexadecimal or unpadded base64url. The API accepts 32-256 characters from `A-Z`, `a-z`, `0-9`, `_`, and `-`. Do not use a password, public hardware ID, or biometric data. An identifier already registered to another student cannot be reused.

Approval prepares a separate 256-bit bearer secret, encoded as 64 hexadecimal characters, for `Authorization: Bearer <bearerToken>`. The device receives it **once**, in its first successful `POST /ssacademy/api/devices/status` response after approval. The app must save it securely before making further status checks and use it for subsequent uploads/downloads. The administrator never sees the secret; no manual transfer is required.

Only a SHA-256 hash is kept for bearer authentication. Until delivery, a random nonce and a separate private server key allow the secret to be derived using HMAC-SHA-256. Delivery atomically removes the nonce, preventing later retrieval, including after a restart. Registration retries, approval responses, and administrative listings never contain the bearer secret.

Approval lasts 90 days. **Generate bearer token** on an approved registration prepares a fresh secret for one-time device delivery, immediately invalidates its previous secret, and starts a new 90-day period without changing import ownership. A lost secret or a lost delivery response cannot be recovered; generate another. The device must not run concurrent status polls during provisioning. Revocation and deletion block syncs and cancel pending delivery. There are at most 20 registrations per normalized student and 2000 total, including pending, approved, expired, and revoked entries.

Approved tokens can upload ssAcademy data and download an owned import by ID. They cannot list collections, browse the viewer, edit, delete, manage tokens/users, or access other portal apps. Downloads remain owner-scoped even for tokens linked to administrators.

Without a linked portal account, imports belong to a stable app-registration owner ID and display the student name. Separate registrations remain isolated even if they use the same student name; creating a matching portal account later does not transfer their imports. Administrators always see and can edit these imports through **Collections**. Deleting a registration invalidates its token; re-registering creates a new owner and does not regain access to the old imports.

Registrations that match an existing portal account retain that optional account link and its import ownership, including after an account rename. Existing registrations and imports are preserved. Account revocation, role changes, deletion, or recovery still invalidate linked devices; approving an account again does not revive its devices. Token approval itself does not require that linked account to be approved.

Protected API requests validate their session or token against the portal account service and fail closed if it is unavailable. Browser mutations require the exact configured portal origin. Mobile enrollment and status endpoints do not require a browser session or authorization header.

### Mobile Registration

`POST /ssacademy/api/devices/register` with `Content-Type: application/json`:

```json
{
  "student": "Learning student",
  "fingerprintToken": "<stable per-installation identifier>"
}
```

Replace the placeholder with the actual private identifier in the request body, never a URL/query parameter. Student names use portal normalization (case-insensitive matching, NFKC, trimmed and collapsed whitespace; 2-64 characters). The mobile app should retain the original student/identifier pair for registration retries and status checks, and store the separately delivered bearer secret securely for syncs.

The `student` field replaces `username` in registration/status requests and device responses, including the app approval listing and updates. Clients must send `student`; legacy `username` fields are rejected with HTTP 400. Existing registrations, approvals, and tokens are preserved.

New registrations return **202** with `pending` status. Repeating the same pair returns **200** with its existing status and does not extend approval or revive revoked/expired access. A token already registered under a different student returns **409**.

```json
{
  "device": {
    "id": "server-generated-uuid",
    "student": "Learning student",
    "fingerprint": "0123456789abcdef",
    "status": "pending",
    "expiresAt": null
  }
}
```

`POST /ssacademy/api/devices/status` accepts the same JSON pair and returns **200**. Status is `pending`, `approved`, `revoked`, or `expired`; `expiresAt` is null before approval and otherwise Unix milliseconds. An absent pair returns **404**, including after an administrator deletes the registration. Registering after deletion creates a new pending request, not approved access.

The first successful status check after approval/rotation includes the new secret as a top-level `bearerToken`:

```json
{
  "device": {
    "id": "server-generated-uuid",
    "student": "Learning student",
    "fingerprint": "0123456789abcdef",
    "status": "approved",
    "expiresAt": 1800000000000
  },
  "bearerToken": "<new 64-character secret>"
}
```

Subsequent status responses omit `bearerToken`. Missing, expired, revoked, or already-delivered registrations cannot retrieve it. Responses use `Cache-Control: no-store`. The app should retain its saved bearer token when a later response omits the field.

Each public endpoint is limited to 10 requests per minute per client and a 1 KiB JSON body. Poll status with backoff, respect HTTP 429, and stop uploading when access is rejected. Native requests normally omit `Origin`; any supplied `Origin` must match the portal exactly. Registration and status do not accept cookies as substitutes for the student/token pair, and never reveal another user's account details.

### Existing Tokens

Existing fingerprint-based registrations, approvals, accounts, passkeys, imports, and edits are preserved, but **fingerprintToken no longer authenticates uploads or downloads**. For each previously approved registration, an administrator must choose **Generate bearer token**; the device receives the new secret once through its next status check using the original student/identifier pair.

Older server-generated upload credentials remain retired; legacy token rows are not consulted. No old credential is automatically converted into a bearer secret.

## Upload API

`POST /ssacademy/api/imports`

```http
Content-Type: application/json
Authorization: Bearer <server-generated bearerToken>
```

```json
{
  "source": "Learning tablet",
  "data": {
    "format": "ssAcademy-collections",
    "version": 1,
    "rewards": {
      "LOLLIPOP": { "whole": 3, "fragments": 2 },
      "TOYS_1": { "whole": 1, "fragments": 0 }
    },
    "pokemons": ["PIKACHU", "BULBASAUR"]
  }
}
```

`source` is a required 1-80 character label. `data` is the parsed export object. Do not send multipart/form-data, a file name, or base64 file contents.

For settings sync, include `"settings": { "show_timer": true, "text_size_percent": 120 }` alongside `rewards` and `pokemons` in `data`. The owned import detail/download response returns the same optional `settings` object. The upload receipt does not include settings values.

New records return **201**. Device syncs replacing an existing owner/source record return **200** with `duplicate: false` and `updated: true`; identical current-data retries return **200** with `duplicate: true`. Manual imports deduplicate against the original owner/source/data. Token responses contain a receipt only, without collection or settings values:

```json
{
  "duplicate": false,
  "import": {
    "id": "server-generated-uuid",
    "source": "Learning tablet",
    "format": "ssAcademy-collections",
    "version": 1,
    "importedAt": 1790000000000
  }
}
```

Example JavaScript upload using a parsed `exportedCollections` object:

```js
const response = await fetch(`${process.env.PORTAL_ORIGIN}/ssacademy/api/imports`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${process.env.SSACADEMY_BEARER_TOKEN}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({ source: 'Learning tablet', data: exportedCollections }),
});
if (!response.ok) throw new Error(`Upload failed: ${response.status}`);
const receipt = await response.json();
```

Use your actual HTTPS portal origin and trust its certificate. Do not disable TLS verification, publish secrets, or put them in public client code. The example environment variable contains the new server-generated bearer secret, not the registration identifier or displayed fingerprint ID. The Android client must handle the optional `bearerToken` in status responses and persist it securely; its source is not changed in this repository.

## Download API

`GET /ssacademy/api/imports/:id` accepts `Authorization: Bearer <server-generated bearerToken>` without a browser-session cookie or `Origin` header. Use the import ID returned by an upload receipt. The response is `{ "import": ... }`, with the same current values and edit metadata returned to the browser; the response shape has not changed. Responses use `Cache-Control: no-store`.

Tokens can download only imports owned by their app registration or linked portal account. Missing or other-owner imports return **404**, including for administrator-owned tokens. Missing, unapproved, revoked, expired, or replaced credentials return **401**; an unavailable portal account service returns **503**. The endpoint is not anonymous. Browser sessions continue to work with their existing owner/administrator access.

## Read and Admin API

These endpoints require an approved portal browser-session cookie, except the import detail/download route described above. Device tokens are rejected on the other routes.

| Method and path | Purpose |
| --- | --- |
| `GET /ssacademy/api/me` | Current user |
| `GET /ssacademy/api/schema` | Format, version, reward catalog, and limits |
| `GET /ssacademy/api/imports` | All owners' records for administrators; own records for members |
| `GET /ssacademy/api/imports?scope=all` | Administrator-only all-owner list |
| `GET /ssacademy/api/imports/:id` | Values and edit metadata; browser owner/admin or approved owner device token |
| `PATCH /ssacademy/api/imports/:id` | Administrator-only value editing |
| `DELETE /ssacademy/api/imports/:id` | Delete a snapshot and its child records; members must own it, administrators can delete any |
| `GET /ssacademy/api/tokens` | Administrator-only app registration metadata, without secrets |
| `PATCH /ssacademy/api/tokens/:id` | Administrator-only approval/rotation or revocation using `{ "status": "approved" }` or `{ "status": "revoked" }` |
| `DELETE /ssacademy/api/tokens/:id` | Administrator-only registration deletion; immediately removes upload access |

Import listing supports `search`, `source`, `page` (default 1), and `pageSize` (default 25, maximum 100). Administrators always receive all owners' records, including with legacy `scope=mine` requests. Members receive only their own records and cannot request `scope=all`. Timestamps are Unix milliseconds.

App registration listing returns `{ devices, total, page, pageSize }` and accepts `search` (literal student substring), `status` (empty for all, or `pending`, `approved`, `revoked`, `expired`), `page` (default 1), and `pageSize` (default 50, maximum 100). Approval requires a signed-in portal administrator, not a portal account for the student.

Approval/rotation and revocation return `{ "device": { ... } }` with `Cache-Control: no-store`, never the bearer secret. Administrative device metadata includes `hasBearerToken` so clients can identify registrations that still need credential generation.

An edit sends the complete replacement data and the revision from the detail endpoint:

```json
{
  "revision": 1,
  "data": {
    "format": "ssAcademy-collections",
    "version": 1,
    "rewards": { "LOLLIPOP": { "whole": 4, "fragments": 0 } },
    "pokemons": ["PIKACHU"]
  }
}
```

Omitted rewards/animations are removed from the current values. The response contains the saved `import` and its revision. No-op edits keep the current revision. `sha256` describes current normalized data; `importedSha256` preserves the original ingest fingerprint used for deduplication.

Errors use `{ "error": "..." }`: 400 invalid data, 401 unauthenticated/unapproved token, 403 permission/origin failure, 404 absent/not-owned data, 409 stale edit or registration conflict, 413 oversized data, 415 wrong media type, 429 request/registration limit, and 503 authentication service unavailable. Imports are limited to 30 per minute per client; other app requests share a 180-per-minute limit, with the tighter registration/status limits described above.

## Storage and Operations

The `ssacademy` Compose service uses Node.js 24, Fastify, SQLite, and a small browser-native UI. Icons/fonts are local, and theme colors are copied from the portal when building the image.

ssPortal owns the daily 03:00 timer through its reusable [operation registry](../../portal/config/operations.json); ssAcademy contains only the retention handler, not a scheduler. ssPortal calls `POST /ssacademy/internal/operations/retention` with the private `x-ssportal-operation-key` credential. The handler returns 204 on success and rejects browser/device credentials; the gateway blocks its internal path. `OPERATIONS_KEY_PATH` points to the shared key (Docker: `/app/operations/operations.key`, mounted read-only from `ssportal_operations_data`). Missing/invalid key files fail closed.

Scheduling uses the portal's timezone (UTC by default in Docker), including daylight-saving changes; set the portal service's `TZ` for another timezone. Portal logs record scheduled failures, with another attempt at the next daily run. ssAcademy's startup/access cleanup still handles expired older records independently. See [Scheduled Operations](../../README.md#scheduled-operations) for adding jobs for other apps.

The `ssportal_ssacademy_data` volume contains `/app/data/academy.sqlite` and WAL/SHM files. Tables are `imports`, `reward_balances`, `collected_animations`, `import_settings`, and `import_edits`. Settings are stored as parsed per-key values, not a raw export blob; existing imports migrate without settings. Device hashes and approval metadata live separately in `academy_devices` in the portal identity database. Deleting a portal account removes its linked registrations and prevents access, but does not automatically erase its imported records.

The portal creates a private 32-byte delivery key beside its authentication database at `<AUTH_DB_PATH>.sync-key` (Docker: `/app/data/auth.sqlite.sync-key`). Back up and restore it with the auth database. Do not commit or expose this key. A missing or mismatched key fails closed for pending deliveries; restore it, or revoke all pending credentials before generating replacements. Already-delivered bearer authentication uses its stored hash and does not require this key.

```powershell
docker compose up -d --build --wait portal ssacademy gateway
docker compose logs --tail 100 ssacademy
```

Stop ssAcademy before copying its entire data directory for a consistent backup. Back up portal account data too, since imports reference portal user IDs. Preserve both data volumes during updates; restore ssAcademy files with UID 1000 ownership. Do not run `docker compose down -v` unless intentionally deleting data. Horizontal scaling requires replacing local SQLite with a shared transactional database.

The gateway intentionally does not use the cookie-only `portal_session` snippet for ssAcademy: this service handles public mobile enrollment and enforces portal-session or scoped-token authorization for protected endpoints itself. Keep `PORTAL_INTERNAL_URL` private and controlled. Only the gateway has published ports. Liveness at `/ssacademy/health` exposes no records.

For isolated local development, use `npm --prefix portal_apps/ssAcademy ci` and `npm --prefix portal_apps/ssAcademy run dev` with a reachable `PORTAL_INTERNAL_URL`. The complete browser workflow must use the same public origin as the portal; Docker is recommended. `HOST`, `PORT`, `ACADEMY_DB_PATH`, and `PORTAL_THEME_PATH` are configurable. Cross-origin access is not enabled.

## Tests

```powershell
npm --prefix portal_apps/ssAcademy ci
npm --prefix portal_apps/ssAcademy test
npm --prefix portal test
npm --prefix portal run test:e2e -- academy.spec.ts
```

Live `npm --prefix portal run test:stack` checks use `STACK_URL` for the canonical HTTPS origin and `STACK_CA_CERT` for the trusted CA. When connecting directly to a gateway behind a public proxy, `STACK_CONNECT_ADDRESS` and `STACK_CONNECT_PORT` can select its IP and HTTPS port without changing the hostname, Host header, or TLS verification. Set `STACK_HTTP_URL` to the actual HTTP listener. These checks do not register live devices or upload collection data.

Tests use isolated databases and real portal test sessions. Coverage includes JSON-only ingestion, normalized storage, duplicate uploads, rollback, ownership, identifier enrollment, one-time bearer provisioning, rotation/revocation, expiry, account binding, hashed storage, credential migration, filtering, administrator editing, revision conflicts, dark mode, and mobile layout. No live devices or production records are created by browser tests.