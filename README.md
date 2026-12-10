# ImageVault (v1.0 — Phase 2 Step 3.3)

**ImageVault** is a lightweight, mobile-first Progressive Web App (PWA) designed with a futuristic Black + Neon Green (`#05070A` / `#00FF88` / `#063D2A`) glassmorphism interface. Phase 1 provides the client-side IndexedDB v2 vault and offline App Shell; Phase 2 builds the Cloudflare Pages Functions backend foundation (Step 2.2), Automated API Tests (Step 2.3), D1 Database Integration (Step 3.1), R2 Storage Foundation (Step 3.2), and Secure Image Upload API (Step 3.3).

> **Current Implementation Stage:** Phase 1 + Phase 2 Step 2.2, 2.3, 3.1, 3.2 & 3.3 (Secure Upload API — Security Hardened)  
> **Not Yet Implemented:** Owner login/session creation, authentication middleware, album publishing API, public album page, share URL endpoint, and public image delivery.

---

## Project Structure

```text
imagevault/
├── index.html
├── manifest.json
├── sw.js
├── _headers
├── _routes.json
├── wrangler.toml
├── package.json
├── README.md
├── migrations/
│   └── 0001_initial_schema.sql
├── .github/
│   └── workflows/
│       ├── api-tests.yml
│       └── generate-icons.yml
├── functions/
│   └── api/
│       ├── _middleware.js
│       ├── health.js
│       ├── [[path]].js
│       ├── albums/
│       │   └── [albumId]/
│       │       └── images.js  (POST /api/albums/{albumId}/images)
│       └── _lib/
│           ├── auth.js        (Fail-closed trusted ownerId guard)
│           ├── cors.js        (Origin allowlist for GET, POST, OPTIONS)
│           ├── database.js    (D1 binding guard, prepared statements, atomic draft insert)
│           ├── env.js
│           ├── errors.js
│           ├── response.js
│           ├── storage.js     (R2 private bucket ops)
│           ├── upload.js      (Bounded single-buffer <=25 MiB stream, binary signature & filename validation)
│           └── validation.js
├── tests/
│   ├── api-step-2-2.test.mjs
│   ├── d1-step-3-1.test.mjs
│   ├── r2-step-3-2.test.mjs
│   └── upload-step-3-3.test.mjs
├── icons/
├── scripts/
├── css/
└── js/
