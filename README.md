# ImageVault (v1.0 — Phase 2 Step 3.4)

**ImageVault** is a lightweight, mobile-first Progressive Web App (PWA) built with Cloudflare Pages, Cloudflare Pages Functions, D1, and private R2 storage.

> **Current Implementation Stage:** Phase 1 + Phase 2 Step 2.2, 2.3, 3.1, 3.2, 3.3 & 3.4 (Anonymous Album Lifecycle, AI-Compatible Public Sharing & 1-Hour Expiration)  
> **Status:** Implementation Pending Security Review (Not Yet Production Ready)

---

## Step 3.4 Workflow Overview (No Login / No Registration)

1. `POST /api/albums` — Creates an anonymous `draft` album (`owner_id = NULL`) and returns a high-entropy `uploadToken` **once** (only its SHA-256 hash is stored in D1; valid for 1 hour).
2. `POST /api/albums/{albumId}/images` — Validates `Authorization: Bearer <uploadToken>`, enforces `25 MiB` stream byte limit + binary image signature (`JPEG/PNG/WebP/GIF/AVIF`), caps each album at `20` images / `100 MiB`, stores original bytes in private R2 (`VAULT_BUCKET`), and inserts ordered metadata into D1 (`album_images`).
3. `POST /api/albums/{albumId}/publish` — Validates `uploadToken`, ensures the album is non-empty and all objects exist in R2, invalidates `upload_token_hash`, sets `published_at` and `expires_at = published_at + 3,600s` (1 hour UTC, counted strictly from publish time), and returns a distinct `shareUrl` (`/a/{shareToken}`).
4. `GET / HEAD /a/{shareToken}` — Server-rendered, JavaScript-free HTML5 page listing images in original upload order (`<img src="/media/{shareToken}/{imageId}">`), returning `410 Gone` immediately once the 1-hour expiration is reached.
5. `GET / HEAD /media/{shareToken}/{imageId}` — Streams original untouched bytes (including animated GIFs) from private R2 with `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and `Referrer-Policy: no-referrer`, returning `410 Gone` immediately after expiration.
6. `cleanup-worker/` — Cron Worker (`*/5 * * * *` UTC) that claims expired published albums using an atomic `cleanup_lock_until` lease and fair scheduling (Two-Lane Quota + Rollover, plus 5-minute starvation promotion for both `failed` and stale-lock `processing` rows), deletes R2 objects idempotently, and deletes D1 records only after all R2 deletions succeed.

---

## Cloudflare Dashboard Configuration Required

1. **D1 Database (`VAULT_DB`):**
   - Apply both `migrations/0001_initial_schema.sql` and `migrations/0002_anonymous_album_expiration.sql`.
   - Bind `VAULT_DB` to both the **ImageVault Pages project** and the **imagevault-cleanup-worker** (replacing `<CLOUDFLARE_D1_DATABASE_ID>` in `wrangler.toml` and `cleanup-worker/wrangler.toml`).
2. **Private R2 Bucket (`VAULT_BUCKET`):**
   - Bind `imagevault-originals` as `VAULT_BUCKET` on both the **ImageVault Pages project** and **imagevault-cleanup-worker**.
   - Keep public R2 access strictly **disabled**.
3. **Free Cloudflare WAF Rate Limiting (Recommended Edge Layer):**
   - In **Cloudflare Dashboard → Security → WAF → Rate limiting rules**, add a free-tier rule covering `/api/albums*`, `/a/*`, and `/media/*` in front of the built-in D1 hashed-IP `rate_limits` table.
4. **Cleanup Worker Deployment:**
   - Deploy `cleanup-worker/` separately as a Cloudflare Worker with Cron Trigger `*/5 * * * *`.

---

## Automated Verification (GitHub Actions)

`npm test` (`node --test tests/*.test.mjs`) runs automatically via `.github/workflows/api-tests.yml` across:
- `tests/api-step-2-2.test.mjs`
- `tests/d1-step-3-1.test.mjs`
- `tests/r2-step-3-2.test.mjs`
- `tests/upload-step-3-3.test.mjs`
- `tests/share-expiration-cleanup-step-3-4.test.mjs`

> **Important:** Automated tests use in-memory D1 and R2 mocks and do not constitute live Cloudflare D1/R2/Cron runtime verification.
