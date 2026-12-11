# ImageVault (v1.0 — Production Deployment Guide)

**ImageVault** is a lightweight, mobile-first Progressive Web App (PWA) built with Vanilla HTML/CSS/JS, Cloudflare Pages, Cloudflare Pages Functions, D1, a private R2 bucket, and a separate Cron Cleanup Worker.

---

## Architecture Summary

- **Main App (Cloudflare Pages + Pages Functions):**
  - Static PWA assets served from root (`.`) via `pages_build_output_dir = "."`.
  - Dynamic routes routed strictly via `_routes.json` (`/api/*`, `/a/*`, `/media/*`).
  - Anonymous album lifecycle (`POST /api/albums` -> Bearer `uploadToken` -> `POST /api/albums/{id}/images` -> `POST /api/albums/{id}/publish` with 1-hour / `3,600s` expiration).
  - JavaScript-free, AI-compatible public share HTML (`/a/{shareToken}`) and private R2 image streaming (`/media/{shareToken}/{imageId}`).
- **Cleanup Worker (`cleanup-worker/`):**
  - Separate Cloudflare Worker running every 5 minutes (`*/5 * * * *` UTC) to clean expired albums from R2 first and then D1.

---

## Cloudflare D1 Migration Tracking (Important for Console-Created Schemas)

If `albums`, `album_images`, `rate_limits`, and the 6 indexes were created directly in the **Cloudflare D1 Console**, **do NOT re-run `0001_initial_schema.sql` or `0002_anonymous_album_expiration.sql`**. Instead, run this non-destructive baseline SQL once in the **Cloudflare D1 Console** so Wrangler records them as already applied without touching existing tables:

```sql
CREATE TABLE IF NOT EXISTS d1_migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE,
  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);

INSERT OR IGNORE INTO d1_migrations (name) VALUES
  ('0001_initial_schema.sql'),
  ('0002_anonymous_album_expiration.sql');
