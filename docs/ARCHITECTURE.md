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

- **API Gateway (`HttpApi`)** — the HTTP API fronting the Lambda. Exposes exactly two routes: `GET /v1/item/{item_id}` and `POST /v1/report`. CORS is open (the page calls it same-origin through CloudFront, but direct calls work too), and access logs go to a CloudWatch log group with 30-day retention.

- **Lambda (`ApiFunction`)** — one Node.js 22 handler for both routes. It validates and sanitizes finder input, enforces rate limiting, reads/write DynamoDB, and triggers owner notifications. `GET /v1/item/{id}` returns only `item_id`, `item_label`, and `status` — never owner fields. Notification failures are logged, never surfaced to the finder.

- **DynamoDB `items` table** — the registry of stickers: `item_id`, label, status, owner email/phone, and per-item `notify_email`/`notify_sms` flags. Seeded by `scripts/seed-items.mjs`.

- **DynamoDB `reports` table** — one record per finder submission (finder name/contact, message, timestamp), with an `item_id`-indexed GSI for looking up an item's reports.

- **DynamoDB `rate_limits` table** — per-IP report counters with a TTL on `expires_at`, enforcing 5 reports/hour/IP without any always-present state.

- **SES** — emails the owner a "Someone found your item" message containing the finder's contact and message, sent from the verified `SenderEmail` identity.

- **SNS** — optional SMS heads-up ("Someone found your item …"), sent only for items with `notify_sms` enabled and an `owner_phone` on file.

## Data model

Three on-demand DynamoDB tables, all created by `template.yaml`.

**`items`** — sticker registry (PK `item_id`). Written by `scripts/seed-items.mjs`; read by the Lambda on every scan and report.

| Attribute | Notes |
|---|---|
| `item_id` | PK. Code printed in the QR URL; 4–32 chars of `[A-Za-z0-9_-]`. |
| `owner_email` | Never exposed to finders. |
| `owner_phone` | Optional; never exposed to finders. |
| `notify_email` | Default `true`. |
| `notify_sms` | Default `false`; requires `owner_phone`. |
| `item_label` | Optional, e.g. "Blue water bottle". |
| `status` | `active` or `disabled`. Disabled IDs get the generic 404. |
| `created_at` | ISO 8601, set by the seeder. |

Access pattern: consistent `GetItem` by `item_id`.

**`reports`** — finder submissions (PK `report_id`, GSI `item_id-index` on `item_id` + `created_at`).

| Attribute | Notes |
|---|---|
| `report_id` | UUID, assigned by the Lambda. |
| `item_id` | Links to `items`. |
| `finder_name` | Optional. |
| `finder_contact` | Email or phone chosen by the finder. |
| `message` | 10–1000 chars. |
| `created_at` | ISO 8601. |

Access patterns: `PutItem` per report; `Query` on the GSI is reserved for a future owner dashboard (no API route yet).

**`rate_limits`** — abuse protection (PK `pk`, TTL `expires_at`).

| Attribute | Notes |
|---|---|
| `pk` | `{sourceIp}#{hourWindow}` — one counter per IP per fixed hour. |
| `count` | Reports in the current window; max 5. |
| `expires_at` | TTL, set to now + 2 h so rows clean themselves up. |

Because the window is fixed, up to 10 reports can arrive at a window boundary (5 to finish one hour, 5 to start the next).

## Report submission flow

`POST /v1/report` runs these steps in order:

1. Parse the JSON body — malformed body → `400`.
2. Validate and sanitize: `item_id` format, `finder_contact` required (email or phone), `message` 10–1000 chars, `finder_name` ≤ 100 chars — any failure → `400`.
3. Rate limit by source IP (see `rate_limits` above) — 6th report in the hour → `429`.
4. Load the item — unknown or `status != active` → generic `404`, identical for both.
5. Write the report to `reports`.
6. Notify the owner: SES email when enabled and `notify_email` is true; SNS SMS when `notify_sms` is true and `owner_phone` exists. Notification failures are logged, never returned to the finder.
7. Return `200 {"ok":true}`.

## Data boundaries and privacy

- Finder-visible responses contain only `item_id`, `item_label`, `status`. `owner_email`/`owner_phone` exist only in DynamoDB and in the message to the owner.
- Unknown and disabled IDs return the same generic 404 — no oracle for registered IDs.
- Finder input is stripped of control characters and length-capped before storage and email.
- S3 is readable only via CloudFront's OAC-signed requests (source-ARN bucket policy); the Lambda is reachable only through API Gateway.
- Lambda IAM is scoped to the three table ARNs and the SES identity; `sns:Publish` stays on `*` because direct-to-phone SMS has no topic ARN to scope to.

## Owner flow (v1)

The owner's only touchpoint in v1 is the SES email, which includes the finder's contact so the owner can reply directly. Reports are not readable through any API route yet — the `reports` GSI is reserved for a future dashboard. Disabling a sticker means setting `status = disabled` on its `items` row (currently a manual DynamoDB write).

## Supporting tooling

- `frontend/index.html` — the mobile-first finder page; plain HTML/CSS/JS, no build step. Reads the item ID from the URL and calls the API same-origin.
- `scripts/generate-qr.mjs` — turns the items CSV into QR codes (SVG/PNG) and a print-ready sticker sheet.
- `scripts/seed-items.mjs` — loads the items CSV into the DynamoDB `items` table.
- `scripts/mock-server.mjs` — serves the frontend with a mocked API locally (`npm run mock`).
- `test/run-tests.mjs` — handler tests with fake AWS dependencies (`npm test`).
