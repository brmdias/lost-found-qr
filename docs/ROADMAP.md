# Roadmap

Evolution of the Lost & Found QR sticker app, from the current single-user prototype to a hardened public service.

## 0.1 — Current state

Finder scans a QR code, submits a form, and the owner is notified by email. Owners can manage items and view reports through the owner dashboard (`frontend/owner.html`). There is no authentication yet.

Foundation in place: private S3 + CloudFront OAC, per-IP rate limiting, input sanitization, no owner data leakage in the `GET /v1/item/{id}` endpoint, structured Lambda logs, CloudWatch dashboard and alarms, and CI/CD pipelines (tests + `sam validate` on PR, repeatable dev deploy).

## 0.2 — Owner item management (single-user) ✅ Implemented

All deliverables completed:

- ✅ UI to list, register, edit, and deactivate items (`frontend/owner.html`)
- ✅ Reports inbox: in-app view of reports per item with status management (`new` → `contacted` → `resolved`)
- ✅ Status lifecycle explicitly defined: `active` → `reported` → `returned` / `closed` / `disabled`
- ✅ Data model prep: `owner_id` added to the items table (default `"default"`, ready for 0.3 multi-tenancy)

### Observability & alerting ✅ Implemented

- ✅ Structured Lambda logs (JSON with `level`, `msg`, `timestamp`, context fields)
- ✅ CloudWatch dashboard: reports count, error rate, latency (p50/p95), throttles
- ✅ CloudWatch alarms: high error rate (>5 errors/5min), throttles, high latency (p95 > 5s)
- ✅ Failed owner notifications never lose a report: reports persisted in DynamoDB, visible in reports inbox

### CI/CD ✅ Implemented

- ✅ GitHub Actions pipeline running tests and `sam validate` on every pull request (`.github/workflows/ci.yml`)
- ✅ Repeatable deploy to a dev stage via `workflow_dispatch` (`.github/workflows/deploy-dev.yml`)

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

## 0.6 — UI Modernization

The current frontend (`frontend/index.html`, `frontend/owner.html`) is functional but basic: no navigation between pages, a plain landing page, and no design system. This milestone modernizes the UI while keeping the "no build step" approach (plain HTML/CSS/JS served from S3).

**Benchmark:** Industry leaders like Airbnb (public trust-focused UX) and Linear (SaaS dashboard polish) set the bar at 9/10. The initial 0.6 proposal rated ~6/10. This expanded scope targets 8-9/10.

### 0.6a — Foundation (design system & core components)

#### Navigation & Information Architecture

- **Global navbar** across all pages: Home, How it works, Owner Dashboard, with active page indicator.
- **Appealing homepage** at `/`: hero section with value proposition, problem explanation, "how it works" (3 steps), social proof section, and clear call-to-action.
- **Footer** on all pages: company links, support, legal, social, status page link.
- **Breadcrumbs** for deeper pages (owner dashboard item details).

#### Design System & Tokens

- **Typography**: Custom font (Inter or similar), defined scale (h1-h6, body, caption), proper line heights.
- **Color system**: Primary, secondary, accent, semantic (success, warning, error, info), with light/dark variants. WCAG AA compliant.
- **Spacing**: 8pt grid system with defined tokens (xs, sm, md, lg, xl).
- **Border radius & shadows**: Consistent scale for cards, buttons, modals.
- **Design tokens** as CSS custom properties.

#### Component Library

- **Buttons**: Primary, secondary, danger, ghost, with all states (default, hover, focus, active, disabled, loading).
- **Cards**: Basic, interactive, with header/body/footer variants.
- **Forms**: Inputs, textareas, selects, checkboxes, radios — all with labels, hints, error states.
- **Modals**: With overlay, header, body, footer, close button, keyboard support.
- **Badges**: For statuses (item status, report status).
- **Navbar**: Responsive, with mobile menu.
- **Loading states**: Skeleton screens for all async content.
- **Empty states**: Deliberate design for no-data scenarios with actionable CTAs.
- **Inline SVG icon set** (no external dependencies).

#### Content & Copywriting

- **Micro-copy guidelines**: Contextual, helpful, action-oriented.
- **Error messages**: Clear, actionable, never technical.
- **Empty state copy**: Encouraging, explains next steps.
- **Homepage copy**: Benefit-driven hero, clear value proposition.

### 0.6b — Polish & Advanced Features

#### Animations & Micro-interactions

- **Page transitions**: Smooth, purposeful (fade, slide).
- **Button feedback**: Hover, click, loading states.
- **Modal animations**: Enter/exit transitions.
- **List animations**: Staggered entrances for dynamic content.
- **Performance**: 60fps, respects `prefers-reduced-motion`.

#### PWA & Mobile Experience

- **Manifest.json**: Name, icons, theme color, display mode.
- **Service worker**: Cache-first for static assets, network-first for API.
- **Install prompt**: Native-like install banner.
- **App shortcuts**: Quick actions from home screen.
- **Offline support**: Graceful degradation for offline scenarios.

#### Trust & Social Proof

- **Security badges**: HTTPS, privacy-focused messaging.
- **Testimonials/reviews**: Social proof section on homepage.
- **Transparency**: Clear privacy policy link, data usage explanation.
- **Trust signals**: "Your data is safe" messaging throughout.

#### Accessibility (WCAG AAA)

- Proper ARIA labels and roles.
- Keyboard navigation for all interactive elements.
- Focus management (visible focus indicators, logical tab order).
- Screen reader support (semantic HTML, ARIA live regions).
- Color contrast AA/AAA compliant.
- `prefers-reduced-motion` support.

#### Performance

- Lighthouse score >90 on all pages.
- First Contentful Paint <1.5s.
- Time to Interactive <3.5s.
- No layout shift (CLS <0.1).

### Non-Goals

- No frontend framework or build step (must remain plain HTML/CSS/JS).
- No changes to backend API or Lambda handler.
- No changes to AWS infrastructure (S3, CloudFront, API Gateway).
- No A/B testing framework (deferred to post-1.0).
- No push notifications (deferred to post-1.0).

## 0.7 — QR Code Self-Service

Empower owners to manage their QR codes directly from the owner dashboard — no scripts, no CSV, no manual file generation. This milestone adds a complete QR code lifecycle inside the UI.

### Generate QR codes

- **On-demand generation**: owners create items directly in the dashboard and generate the QR code immediately, instead of relying on `scripts/generate-qr.mjs` with a CSV.
- **Batch generation**: select multiple items and generate all QR codes at once.
- **Customizable design**: choose sticker layout, size, and branding (logo, colors) before generating.

### Download QR codes

- **Individual download**: download a single QR code as PNG, SVG, or PDF.
- **Batch download**: download all QR codes for selected items as a ZIP file.
- **Print-ready sheet**: generate a print-ready HTML/PDF sticker sheet with all QR codes laid out for printing and cutting.

### View QR codes

- **QR code preview**: visual preview of each QR code in the item list and detail view.
- **Test scan**: built-in QR code scanner/test tool so owners can verify the QR code resolves correctly before printing.
- **QR code status indicator**: visual badge showing whether a QR code is active, disabled, or pending.

### Deactivate QR codes

- **Deactivate from UI**: owners can deactivate a QR code (set item status to `disabled`) directly from the dashboard, with confirmation dialog.
- **Bulk deactivate**: select multiple items and deactivate them at once.
- **Reactivation**: option to reactivate a previously disabled QR code.

### Non-Goals

- No changes to the underlying QR generation algorithm (still uses the same library as `scripts/generate-qr.mjs`).
- No custom QR code styling beyond basic branding (logo, colors) — deferred to post-1.0.
- No integration with third-party print services — deferred to post-1.0.

## 1.0 — Public and hardened

- WAF with rate-based rules in front of CloudFront.
- Security headers on the frontend and locked-down CORS (currently `*`).
- Privacy: a retention/deletion policy for finder personal data stored in the `reports` table (GDPR).
- Security audit and load/abuse testing.

## Cross-cutting recommendations

These should not wait until 1.0:

- **Unpredictable item IDs:** QR codes are bearer tokens. Use cryptographically random IDs (e.g. 128-bit) so `/item/{id}` cannot be enumerated. Should have started in 0.2 — prioritize before public launch.
- **Least-privilege IAM:** audit the Lambda role in `template.yaml` now, not at launch.
- **Secure defaults from 0.3:** auth, tenant isolation, and WAF are much cheaper to add before public traffic than after.
