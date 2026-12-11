# ImageVault (v1.0 — Full Vault + 100 MB Hourly Quota + Admin Access)

**ImageVault** is a mobile-first Progressive Web App (PWA) built with Vanilla HTML/CSS/JS, Cloudflare Pages, Cloudflare Pages Functions, D1, a private R2 bucket, and a separate Cron Cleanup Worker.

---

## Core Capabilities

- **Local IndexedDB v2 Vault (Phase 1 Preserved):** Offline App Shell, local original/preview/thumbnail storage, gallery search & layout toggle, performance mode, and animated GIF preservation.
- **Server-Side 100 MB Hourly Upload Allowance:**
  - Visible topbar indicator: `Hourly Usage: 0 MB / 100 MB` (`GET /api/usage`).
  - Atomically enforced server-side (`upload_usage_events` table) using privacy-preserving hashed client identifiers.
  - Separate from each published image's 1-hour (`3,600s`) expiration window.
- **Anonymous 1-Hour Cloud Share:** `POST /api/albums` → Bearer `uploadToken` uploads (`<= 25 MiB` stream + binary signature) → `POST /api/albums/{id}/publish` → JavaScript-free `/a/{shareToken}` & `/media/{shareToken}/{imageId}` (`410 Gone` after 1h).
- **Admin Access System (3–4 Equal-Privilege Codes):**
  - Top-right `Admin Login` entry; no public registration and no separate permission tiers.
  - All valid codes verify via constant-time PBKDF2-SHA256 (`<= 100,000` Workers limit) and issue a server-side D1 session with `HttpOnly; Secure; SameSite=Strict` cookies.
  - Unlocks full management of all albums, all private R2 images, storage/usage overview, and on-demand cleanup.

---

## Secure Setup for 3–4 Admin Access Codes (Without Committing Secrets)

1. Choose 3–4 strong, unique Admin Access Codes (do **not** put them in GitHub).
2. Generate one `pbkdf2_sha256$10000$<salt>$<hash>` string per code:
   - **Desktop/Node:** `node scripts/hash-admin-code.mjs "YOUR-STRONG-CODE"`
   - **Android Phone Browser (100% Offline in Browser Console / Private Snippet):** Run a local WebCrypto PBKDF2 (`10,000` iterations, `SHA-256`, 16-byte random salt) without sending your code over the network.
3. In **Cloudflare Dashboard → Workers & Pages → `imagevault` → Settings → Variables and Secrets**, add **Secret** entries:
   - `ADMIN_CODE_HASH_1`
   - `ADMIN_CODE_HASH_2`
   - `ADMIN_CODE_HASH_3`
   - `ADMIN_CODE_HASH_4` (optional 4th code)
   *(Alternatively, a single comma-separated `ADMIN_CODE_HASHES` secret is also supported.)*

---

## Cloudflare D1 Migrations

Apply `0003_hourly_usage_and_admin_sessions.sql` **without dropping or resetting existing tables**:
- In **Cloudflare Dashboard → D1 SQL Database → `imagevault-db` → Console**, run `migrations/0003_hourly_usage_and_admin_sessions.sql` (uses `CREATE TABLE IF NOT EXISTS` only).
- If tracking via `d1_migrations`, also run:
  `INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0003_hourly_usage_and_admin_sessions.sql');`

---

## Deployment Summary

- **Main Pages Project (`imagevault`):** Pages Git Integration, Build command = *(empty)*, Build output directory = `.`, bindings `VAULT_DB` + `VAULT_BUCKET`, env `ALLOWED_ORIGIN` + `APP_ENV`, and secrets `ADMIN_CODE_HASH_1..4`. Do **not** use `npx wrangler deploy`.
- **Cleanup Worker (`imagevault-cleanup-worker`):** Separate Worker, Root directory = `cleanup-worker`, Deploy command = `npx wrangler deploy`, Cron `*/5 * * * *`, bindings `VAULT_DB` + `VAULT_BUCKET`.
- **Private R2 (`imagevault-originals`):** Keep `r2.dev` / public access disabled.

---

## Automated Tests

Run `npm test` (`node --test tests/*.test.mjs`) via GitHub Actions (**Actions → API Tests → Run workflow**). All tests use in-memory D1/R2 mocks and do not replace live Cloudflare runtime verification.
