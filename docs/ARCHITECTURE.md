# Architecture: request flow and components

When someone scans a sticker, this happens:

```
Phone scans QR → https://d32b3dt9r8l6ly.cloudfront.net/item/ABC123
        │
        ▼
CloudFront (the only public entry point)
        │
        ├─ path starts with /v1/*  ──►  API Gateway  ──►  Lambda  ──►  DynamoDB, SES, SNS
        │
        └─ anything else           ──►  S3 bucket (private)
                                        └─ CloudFront Function rewrites /item/ABC123 → /index.html
                                           (the page's JS reads the ID from the URL and calls /v1/item/ABC123)
```

S3 is **private** — the only way in is via CloudFront, enforced by a bucket policy that only allows requests presenting CloudFront's signature for this exact distribution (OAC). Lambda is likewise reachable only through API Gateway.

## Components

- **CloudFront distribution** — the single public entry point. Terminates HTTPS for the whole site, routes `/v1/*` to the API origin and every other path to the S3 origin, and caches the static page at the edge.

- **S3 bucket (`SiteBucket`)** — private static hosting for the finder page (`frontend/index.html`, sync'd on deploy). All public access is blocked; objects can only be read through CloudFront.

- **Origin Access Control + bucket policy** — the OAC makes CloudFront sign its requests to S3 (SigV4). The bucket policy allows `s3:GetObject` only for the CloudFront service principal and only when the request references this distribution's ARN, so no other origin or user can read the bucket.

- **CloudFront Function (`UrlRewriteFunction`)** — runs at each edge on viewer requests. Extensionless paths such as `/item/ABC123` are rewritten to `/index.html` (and `/` paths get `index.html` appended), which is what makes clean QR URLs serve the single-page app.

- **API Gateway (`HttpApi`)** — the HTTP API fronting the Lambda. Exposes finder routes (`GET /v1/item/{item_id}`, `POST /v1/report`) and owner routes (`/v1/owner/*` for item CRUD and reports inbox). CORS is open (the page calls it same-origin through CloudFront, but direct calls work too), and access logs go to a CloudWatch log group with 30-day retention.

- **Lambda (`ApiFunction`)** — one Node.js 22 handler for all routes. It validates and sanitizes finder input, enforces rate limiting, reads/write DynamoDB, triggers owner notifications, and emits structured JSON logs. `GET /v1/item/{id}` returns only `item_id`, `item_label`, and `status` — never owner fields. Notification failures are logged, never surfaced to the finder.

- **DynamoDB `items` table** — the registry of stickers: `item_id`, `owner_id` (default `"default"`, prepared for 0.3 multi-tenancy), label, status (`active`/`reported`/`returned`/`closed`/`disabled`), owner email/phone, and per-item `notify_email`/`notify_sms` flags. Seeded by `scripts/seed-items.mjs`.

- **DynamoDB `reports` table** — one record per finder submission (finder name/contact, message, status `new`/`contacted`/`resolved`, timestamp), with an `item_id`-indexed GSI for looking up an item's reports.

- **DynamoDB `rate_limits` table** — per-IP report counters with a TTL on `expires_at`, enforcing 5 reports/hour/IP without any always-present state.

- **SES** — emails the owner a "Someone found your item" message containing the finder's contact and message, sent from the verified `SenderEmail` identity.

- **SNS** — optional SMS heads-up ("Someone found your item …"), sent only for items with `notify_sms` enabled and an `owner_phone` on file.

## Supporting tooling

- `frontend/index.html` — the mobile-first finder page; plain HTML/CSS/JS, no build step. Reads the item ID from the URL and calls the API same-origin.
- `frontend/owner.html` — the owner dashboard; item management (list, create, edit status, deactivate) and reports inbox.
- `scripts/generate-qr.mjs` — turns the items CSV into QR codes (SVG/PNG) and a print-ready sticker sheet.
- `scripts/seed-items.mjs` — loads the items CSV into the DynamoDB `items` table.
- `scripts/mock-server.mjs` — serves the frontend with a mocked API locally (`npm run mock`).
- `test/run-tests.mjs` — handler tests with fake AWS dependencies (`npm test`).
- `.github/workflows/ci.yml` — CI pipeline: runs tests and `sam validate` on every PR.
- `.github/workflows/deploy-dev.yml` — repeatable dev deploy via `workflow_dispatch`.
