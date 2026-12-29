# Roadmap

Evolution of the Lost & Found QR sticker app, from the current single-user prototype to a hardened public service.

## 0.1 — Current state

Finder scans a QR code, submits a form, and the owner is notified by email. Items are seeded via CSV; there is no authentication and no owner UI.

Foundation already in place: private S3 + CloudFront OAC, per-IP rate limiting, input sanitization, and no owner data leakage in the `GET /v1/item/{id}` endpoint.

## 0.2 — Owner item management (single-user)

- UI to list, register, edit, and deactivate items (today this is CSV + `scripts/seed-items.mjs` only).
- Reports inbox: owners currently only learn about reports via email. Add an in-app view of reports per item.
- Define the status lifecycle explicitly: `active` → `reported` → `returned` / `closed`. A scan alone should not change status — only a confirmed report should.
- Data model prep: add `owner_id` to the items table now, while there is still only one user. Retrofitting tenancy keys after real data exists is painful.

### Observability & alerting

Today the only telemetry is API access logs with 30-day retention. Add:

- Structured Lambda logs.
- A dashboard with reports count, error rate, and latency.
- CloudWatch alarms on errors and failures.
- Ensure a failed owner notification never loses a report: reports are already persisted in DynamoDB, so surface them in the reports inbox.

### CI/CD

`test/run-tests.mjs` exists but nothing runs it automatically, and every deploy is a manual `sam deploy --guided`. Add:

- GitHub Actions pipeline running tests and `sam validate` on every pull request.
- A repeatable deploy to a dev stage.

## 0.3 — Multi-user MVP

- Login and strict tenant isolation in the Lambda: owner identity comes from an authorizer/JWT claim, never from the request body.
- Auth options that fit this stack: Cognito user pools, passwordless magic links via SES (you already send email, and this removes password storage from the threat model), or a hosted provider such as Clerk/Auth0.
- Per-user rate limits in addition to the existing per-IP limits.

## 0.4 — Public test URL

- Request SES production access. **Blocker:** SES is in sandbox mode and can only send to verified addresses; owner notifications would silently fail otherwise.
- Custom domain instead of the `cloudfront.net` URL, since the URL is printed on stickers.
- Private beta (invite-only) rather than fully open.
- Cost budget alarm via AWS Budgets for SES/SNS/CloudFront spending.

## 0.5 — Data durability & recovery

The DynamoDB tables have no Point-in-Time Recovery, no backups, and no restore runbook. Losing the `items` table means losing the service — and QR stickers already printed with those IDs cannot be trivially reissued.

- Enable DynamoDB Point-in-Time Recovery in the SAM template.
- Write a backup/restore runbook.
- Define RPO/RTO and a procedure for reissuing printed QR codes if the items table is lost.

## 1.0 — Public and hardened

- WAF with rate-based rules in front of CloudFront.
- Security headers on the frontend and locked-down CORS (currently `*`).
- Privacy: a retention/deletion policy for finder personal data stored in the `reports` table (GDPR).
- Security audit and load/abuse testing.

## Cross-cutting recommendations

These should not wait until 1.0:

- **Unpredictable item IDs:** QR codes are bearer tokens. Use cryptographically random IDs (e.g. 128-bit) so `/item/{id}` cannot be enumerated. Start in 0.2.
- **Least-privilege IAM:** audit the Lambda role in `template.yaml` now, not at launch.
- **Secure defaults from 0.3:** auth, tenant isolation, and WAF are much cheaper to add before public traffic than after.
