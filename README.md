# ImageVault (v1.0 — Phase 2 Step 3.2)

**ImageVault** is a lightweight, mobile-first Progressive Web App (PWA) designed with a futuristic Black + Neon Green (`#05070A` / `#00FF88` / `#063D2A`) glassmorphism interface. Phase 1 provides the client-side IndexedDB v2 vault and offline App Shell; Phase 2 builds the Cloudflare Pages Functions backend foundation (Step 2.2), Automated API Tests (Step 2.3), D1 Database Integration (Step 3.1), and R2 Object Storage Foundation (Step 3.2).

> **Current Implementation Stage:** Phase 1 + Phase 2 Step 2.2, 2.3, 3.1 (D1 Layer) & 3.2 (R2 Storage Foundation)  
> **Not Yet Implemented:** Image upload API endpoint, album publishing API, public album page, share URL endpoint, public image delivery, and owner authentication/session management.

---

## Project Structure

```text
imagevault/
├── index.html
├── manifest.json
├── sw.js
├── _headers                 (Static asset headers on Cloudflare Pages)
├── _routes.json               (Limits Pages Functions routing strictly to /api/*)
├── wrangler.toml              (Cloudflare Pages, D1 VAULT_DB, and R2 VAULT_BUCKET config)
├── package.json               (Zero dependencies; enables ESM for node --test)
├── README.md
├── migrations/
│   └── 0001_initial_schema.sql (D1 albums & album_images schema + indexes)
├── .github/
│   └── workflows/
│       ├── api-tests.yml      (Automated Node test runner on push/PR/dispatch)
│       └── generate-icons.yml (Mobile-friendly PNG icon generator)
├── functions/
│   └── api/
│       ├── _middleware.js     (CORS, preflight, security headers, error boundary)
│       ├── health.js          (GET /api/health)
│       ├── [[path]].js        (JSON 404 fallback for unknown /api/* routes)
│       └── _lib/
│           ├── cors.js        (Origin allowlist enforcement; no wildcard *)
│           ├── database.js    (D1 binding guard, prepared statements, masked errors)
│           ├── env.js         (Safe boolean env & binding availability checks)
│           ├── errors.js      (Centralized ApiError & safe 500 masking)
│           ├── response.js    (Consistent JSON envelope & API security headers)
│           ├── storage.js     (R2 binding guard, key validation, raw object ops)
│           └── validation.js  (Method, query, Content-Type, and payload limits)
├── tests/
│   ├── api-step-2-2.test.mjs  (Step 2.2 API foundation tests)
│   ├── d1-step-3-1.test.mjs   (Step 3.1 D1 access layer & migration tests)
│   └── r2-step-3-2.test.mjs   (Step 3.2 R2 storage utility mock tests)
├── icons/
├── scripts/
├── css/
└── js/
