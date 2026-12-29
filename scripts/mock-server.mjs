#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const frontendDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'frontend');
const port = Number(process.env.PORT || 8000);

const items = {
  ABC123: { item_id: 'ABC123', item_label: 'Blue water bottle', status: 'active', owner_email: 'owner@example.com', notify_email: true, notify_sms: false, created_at: new Date().toISOString() },
  XYZ789: { item_id: 'XYZ789', item_label: 'Laptop charger', status: 'reported', owner_email: 'owner@example.com', notify_email: true, notify_sms: false, created_at: new Date().toISOString() },
  KEY042: { item_id: 'KEY042', item_label: 'House keys', status: 'returned', owner_email: 'owner@example.com', notify_email: true, notify_sms: false, created_at: new Date().toISOString() },
  DISABLED1: { item_id: 'DISABLED1', item_label: 'Old wallet', status: 'disabled', owner_email: 'owner@example.com', notify_email: false, notify_sms: false, created_at: new Date().toISOString() },
};

const reports = {
  'r1': { report_id: 'r1', item_id: 'ABC123', finder_name: 'Ana', finder_contact: 'ana@example.com', message: 'Found your bottle near the fountain.', status: 'new', created_at: new Date().toISOString() },
  'r2': { report_id: 'r2', item_id: 'XYZ789', finder_contact: 'carlos@example.com', message: 'Found your charger at the station.', status: 'contacted', created_at: new Date().toISOString() },
};

const ITEM_STATUSES = ['active', 'reported', 'returned', 'closed', 'disabled'];
const REPORT_STATUSES = ['new', 'contacted', 'resolved'];

// In-memory rate limiting: 5 reports/hour/IP
const RATE_WINDOW_MS = 3600 * 1000;
const MAX_REPORTS_PER_HOUR = 5;
const rateLimits = new Map(); // ip -> { count, windowStart }

function checkRateLimit(ip) {
  const now = Date.now();
  const windowIndex = Math.floor(now / RATE_WINDOW_MS);
  const key = `${ip}#${windowIndex}`;
  const existing = rateLimits.get(key);
  if (!existing) {
    rateLimits.set(key, { count: 1, expires: now + 2 * RATE_WINDOW_MS });
    return true;
  }
  existing.count++;
  return existing.count <= MAX_REPORTS_PER_HOUR;
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolve(data));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);

  if (url.pathname.startsWith('/v1/')) {
    // Public routes
    const getMatch = url.pathname.match(/^\/v1\/item\/([^/]+)\/?$/);
    if (req.method === 'GET' && getMatch) {
      const id = decodeURIComponent(getMatch[1]);
      const item = items[id];
      if (!item || !['active', 'reported'].includes(item.status)) return sendJson(res, 404, { error: 'item not registered' });
      return sendJson(res, 200, { item_id: item.item_id, item_label: item.item_label, status: item.status });
    }

    if (req.method === 'POST' && /^\/v1\/report\/?$/.test(url.pathname)) {
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return sendJson(res, 400, { error: 'invalid JSON body' });
      }
      const contact = String(body.finder_contact || '');
      const message = String(body.message || '');
      if (!/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(contact) && !/^\+?[0-9][0-9\s().-]{6,19}$/.test(contact)) {
        return sendJson(res, 400, { error: 'finder_contact must be a valid email or phone number' });
      }
      if (message.trim().length < 10) {
        return sendJson(res, 400, { error: 'message must be at least 10 characters' });
      }
      const item = items[String(body.item_id || '')];
      if (!item || !['active', 'reported'].includes(item.status)) return sendJson(res, 404, { error: 'item not registered' });

      // Rate limit: 5 reports/hour/IP
      const clientIp = req.socket.remoteAddress || 'unknown';
      if (!checkRateLimit(clientIp)) {
        return sendJson(res, 429, { error: 'too many reports from this address, try again later' });
      }

      // Transition active -> reported
      if (item.status === 'active') item.status = 'reported';

      const reportId = 'r' + Date.now();
      reports[reportId] = {
        report_id: reportId,
        item_id: body.item_id,
        finder_name: body.finder_name || '',
        finder_contact: contact,
        message,
        status: 'new',
        created_at: new Date().toISOString(),
      };

      console.log('--- MOCK: email to owner of', body.item_id, '---');
      console.log(JSON.stringify({ from: contact, name: body.finder_name || '(not given)', message }, null, 2));
      return sendJson(res, 200, { ok: true });
    }

    // Owner routes
    if (req.method === 'GET' && /^\/v1\/owner\/items\/?$/.test(url.pathname)) {
      return sendJson(res, 200, { items: Object.values(items) });
    }

    if (req.method === 'POST' && /^\/v1\/owner\/items\/?$/.test(url.pathname)) {
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return sendJson(res, 400, { error: 'invalid JSON body' });
      }
      const itemId = String(body.item_id || '');
      if (!/^[A-Za-z0-9_-]{4,32}$/.test(itemId)) return sendJson(res, 400, { error: 'invalid item_id' });
      if (items[itemId]) return sendJson(res, 409, { error: 'item_id already exists' });
      items[itemId] = {
        item_id: itemId,
        owner_id: 'default',
        item_label: String(body.item_label || ''),
        owner_email: String(body.owner_email || ''),
        owner_phone: String(body.owner_phone || ''),
        notify_email: body.notify_email !== false,
        notify_sms: body.notify_sms === true,
        status: 'active',
        created_at: new Date().toISOString(),
      };
      return sendJson(res, 201, { item_id: itemId, item_label: items[itemId].item_label, status: 'active' });
    }

    const ownerItemMatch = url.pathname.match(/^\/v1\/owner\/items\/([^/]+)\/?$/);
    if (ownerItemMatch) {
      const id = decodeURIComponent(ownerItemMatch[1]);
      const item = items[id];
      if (!item) return sendJson(res, 404, { error: 'item not found' });

      if (req.method === 'GET') {
        return sendJson(res, 200, item);
      }
      if (req.method === 'PATCH') {
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          return sendJson(res, 400, { error: 'invalid JSON body' });
        }
        if (body.status !== undefined) {
          if (!ITEM_STATUSES.includes(body.status)) {
            return sendJson(res, 400, { error: `status must be one of: ${ITEM_STATUSES.join(', ')}` });
          }
          item.status = body.status;
        }
        if (body.item_label !== undefined) item.item_label = body.item_label;
        if (body.owner_email !== undefined) item.owner_email = body.owner_email;
        if (body.owner_phone !== undefined) item.owner_phone = body.owner_phone;
        if (body.notify_email !== undefined) item.notify_email = body.notify_email;
        if (body.notify_sms !== undefined) item.notify_sms = body.notify_sms;
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'DELETE') {
        item.status = 'disabled';
        return sendJson(res, 200, { ok: true });
      }
    }

    const ownerReportsMatch = url.pathname.match(/^\/v1\/owner\/items\/([^/]+)\/reports\/?$/);
    if (req.method === 'GET' && ownerReportsMatch) {
      const itemId = decodeURIComponent(ownerReportsMatch[1]);
      if (!items[itemId]) return sendJson(res, 404, { error: 'item not found' });
      const itemReports = Object.values(reports)
        .filter((r) => r.item_id === itemId)
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      return sendJson(res, 200, { item_id: itemId, reports: itemReports });
    }

    const ownerReportMatch = url.pathname.match(/^\/v1\/owner\/reports\/([^/]+)\/?$/);
    if (req.method === 'PATCH' && ownerReportMatch) {
      const reportId = decodeURIComponent(ownerReportMatch[1]);
      const report = reports[reportId];
      if (!report) return sendJson(res, 404, { error: 'report not found' });
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return sendJson(res, 400, { error: 'invalid JSON body' });
      }
      if (body.status !== undefined) {
        if (!REPORT_STATUSES.includes(body.status)) {
          return sendJson(res, 400, { error: `status must be one of: ${REPORT_STATUSES.join(', ')}` });
        }
        report.status = body.status;
      }
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: 'not found' });
  }

  let filePath = path.normalize(path.join(frontendDir, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!filePath.startsWith(frontendDir)) {
    res.writeHead(403);
    return res.end();
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      fs.readFile(path.join(frontendDir, 'index.html'), (err2, index) => {
        if (err2) {
          res.writeHead(500);
          return res.end('mock server error');
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(index);
      });
      return;
    }
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
    res.writeHead(200, { 'content-type': types[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

server.listen(port, () => {
  console.log(`Mock server on http://localhost:${port}`);
  console.log('Finder:  http://localhost:' + port + '/item/ABC123  (known), /item/UNKNOWN1 (404)');
  console.log('Owner:   http://localhost:' + port + '/owner.html');
});
