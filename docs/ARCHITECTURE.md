# Architecture: request flow, end to end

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

S3 is **private** — the only way in is via CloudFront, enforced by a bucket policy that only allows requests presenting CloudFront's signature for this exact distribution (OAC). Lambda is likewise unpublic except through API Gateway.

## Why CloudFront is there

1. **HTTPS.** This is the big one. S3's website-hosting mode is HTTP-only — to get HTTPS on an S3 site you need a CDN in front of it. The handoff required HTTPS, and browsers agree: on plain HTTP, the page shows "Not secure", some networks (carriers, public Wi-Fi captive portals) inject content into it, and several browser APIs only work in a secure context.

2. **Same-origin API.** CloudFront routes `/v1/*` to API Gateway under the same domain, so the page can `fetch('/v1/report')` relative — no CORS preflights, no API URL baked into the HTML, and you can later swap the API endpoint or add a custom domain without touching the page.

3. **Path rewriting.** `/item/ABC123` isn't a real file — the CloudFront Function rewrites extensionless paths to `/index.html`. That's what makes clean QR URLs work.

4. **Free at your scale.** CloudFront's free tier is 1 TB/month and 10M requests. At ~50 scans/month you're at 0.00x% of that. `PriceClass_100` keeps edge locations (and cost exposure) minimal.

## The honest cons

- **It's the slowest part of the stack.** Creating/updating a distribution takes ~5 minutes — most of your deploy time.
- **One more moving part.** Two origins, an OAC, a rewrite function, a bucket policy with a source-ARN condition — the template's complexity is mostly CloudFront's. It's also historically where deploys of this stack have failed.
- **Caching can bite you.** This is the one that will actually affect you: CloudFront caches `index.html`. After you change the page and re-sync to S3, visitors may keep getting the old version until the cache expires. The fix is an invalidation:
  ```bash
  aws cloudfront create-invalidation --distribution-id <DIST_ID> --paths "/index.html" "/"
  ```
- **Custom domains need ACM certificates** issued in `us-east-1` specifically for CloudFront — a known annoyance if you add `yourdomain.com` later.

## Can you remove it?

Yes, it's mechanically simple — swap the S3 origin for an S3 *website* endpoint (HTTP), point the page at the absolute API Gateway URL (CORS is already enabled on the API for exactly this reason), and handle `/item/xxx` with an S3 error-document redirect. The stack gets smaller, deploys in ~1 minute, and loses the invalidation gotcha.

But I'd argue against it, for one decisive reason: **you lose HTTPS**. A lost-and-found page is a trust product — a stranger who scans a sticker and lands on `http://…` with a "Not secure" banner is measurably less likely to type their name and contact into a form. HTTPS also future-proofs you (browser APIs such as clipboard and geolocation require a secure context) and, at 50 scans a month, CloudFront costs nothing while quietly solving three problems (TLS, routing, same-origin).

The middle path, if CloudFront ever feels like too much: keep it but simplify — e.g., serve the page with a short `Cache-Control` header so updates appear without invalidations.
