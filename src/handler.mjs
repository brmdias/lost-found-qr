function log(level, msg, context = {}) {
  console.log(JSON.stringify({
    level,
    msg,
    timestamp: new Date().toISOString(),
    ...context,
  }));
}

const ITEM_ID_RE = /^[A-Za-z0-9_-]{4,32}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^\+?[0-9][0-9\s().-]{6,19}$/;

const MAX_REPORTS_PER_HOUR = 5;
const MAX_OWNER_REQUESTS_PER_HOUR = 100;
const RATE_WINDOW_SECONDS = 3600;

const MAX_NAME_LENGTH = 100;
const MIN_MESSAGE_LENGTH = 10;
const MAX_MESSAGE_LENGTH = 1000;

const ITEM_STATUSES = ['active', 'reported', 'returned', 'closed', 'disabled'];
const REPORT_STATUSES = ['new', 'contacted', 'resolved'];

// Items in these statuses can receive new reports
const ACCEPTING_REPORTS_STATUSES = ['active', 'reported'];

function json(statusCode, body) {
  return {
    statusCode,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    },
    body: JSON.stringify(body),
  };
}

function sanitizeText(value, maxLength, { multiline = false } = {}) {
  if (typeof value !== 'string') return '';
  const pattern = multiline ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g : /[\u0000-\u001F\u007F]/g;
  return value.replace(pattern, '').trim().slice(0, maxLength);
}

function isValidContact(value) {
  return EMAIL_RE.test(value) || PHONE_RE.test(value);
}

function parseBody(event) {
  let raw = event.body;
  if (raw == null) return null;
  if (event.isBase64Encoded) {
    raw = Buffer.from(raw, 'base64').toString('utf8');
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function sourceIp(event) {
  return event.requestContext?.http?.sourceIp || 'unknown';
}

function getOwnerId(event) {
  const claims = event.requestContext?.authorizer?.jwt?.claims
    || event.requestContext?.authorizer?.claims
    || {};
  return claims.sub || null;
}

async function checkRateLimit(deps, ip, userKey = null) {
  const nowSeconds = Math.floor(deps.now() / 1000);
  const windowIndex = Math.floor(nowSeconds / RATE_WINDOW_SECONDS);
  const expiresAt = nowSeconds + 2 * RATE_WINDOW_SECONDS;

  // Per-IP limit
  const ipPk = `ip#${ip}#${windowIndex}`;
  const ipWritten = await deps.putItem('rate', { pk: ipPk, count: 1, expires_at: expiresAt }, 'attribute_not_exists(pk)');
  if (!ipWritten) {
    const ipCount = await deps.increment('rate', { pk: ipPk }, 'count', expiresAt);
    if (ipCount > MAX_REPORTS_PER_HOUR) return false;
  }

  // Per-user limit (owner routes only)
  if (userKey) {
    const userPk = `user#${userKey}#${windowIndex}`;
    const userWritten = await deps.putItem('rate', { pk: userPk, count: 1, expires_at: expiresAt }, 'attribute_not_exists(pk)');
    if (!userWritten) {
      const userCount = await deps.increment('rate', { pk: userPk }, 'count', expiresAt);
      if (userCount > MAX_OWNER_REQUESTS_PER_HOUR) return false;
    }
  }

  return true;
}

function validateReport(body) {
  const item_id = sanitizeText(body.item_id, 32);
  if (!ITEM_ID_RE.test(item_id)) return { error: 'invalid item_id' };

  const finder_name = sanitizeText(body.finder_name ?? '', MAX_NAME_LENGTH);
  const finder_contact = sanitizeText(body.finder_contact ?? '', 254);
  if (!finder_contact) return { error: 'finder_contact is required' };
  if (!isValidContact(finder_contact)) return { error: 'finder_contact must be a valid email or phone number' };

  const message = sanitizeText(body.message ?? '', MAX_MESSAGE_LENGTH, { multiline: true });
  if (message.length < MIN_MESSAGE_LENGTH) return { error: `message must be at least ${MIN_MESSAGE_LENGTH} characters` };

  return { item_id, finder_name, finder_contact, message };
}

function buildEmail(item, report) {
  const label = item.item_label || report.item_id;
  const lines = [
    'Someone found your item.',
    '',
    `Item: ${label} (${report.item_id})`,
    report.finder_name ? `Finder name: ${report.finder_name}` : 'Finder name: (not given)',
    `Contact: ${report.finder_contact}`,
    '',
    'Message:',
    report.message,
    '',
    `Reported at: ${report.created_at}`,
    '',
    'Reply to the finder directly using the contact above.',
  ];
  return {
    to: item.owner_email,
    subject: `Found: ${label}`,
    text: lines.join('\n'),
  };
}

async function notifyOwner(deps, item, report) {
  const { NOTIFY_EMAIL_ENABLED, NOTIFY_SMS_ENABLED } = process.env;

  if (NOTIFY_EMAIL_ENABLED !== 'false' && item.notify_email !== false && item.owner_email && deps.sendEmail) {
    try {
      await deps.sendEmail(buildEmail(item, report));
    } catch (err) {
      log('error', 'SES email failed', { error: err.message, item_id: item.item_id });
    }
  }

  if (NOTIFY_SMS_ENABLED !== 'false' && item.notify_sms === true && item.owner_phone && deps.sendSms) {
    try {
      await deps.sendSms({
        to: item.owner_phone,
        message: `Someone found your item ${report.item_id}. Check your email.`,
      });
    } catch (err) {
      log('error', 'SNS SMS failed', { error: err.message, item_id: item.item_id });
    }
  }
}

async function handleGetItem(deps, itemId) {
  if (!ITEM_ID_RE.test(itemId)) {
    return json(404, { error: 'item not registered' });
  }
  const item = await deps.getItem('items', { item_id: itemId });
  if (!item || !ACCEPTING_REPORTS_STATUSES.includes(item.status)) {
    return json(404, { error: 'item not registered' });
  }
  return json(200, {
    item_id: item.item_id,
    item_label: typeof item.item_label === 'string' ? item.item_label : '',
    status: item.status,
  });
}

async function handleReport(deps, body, ip) {
  if (!body) {
    return json(400, { error: 'invalid JSON body' });
  }
  const fields = validateReport(body);
  if (fields.error) {
    return json(400, { error: fields.error });
  }

  const allowed = await checkRateLimit(deps, ip);
  if (!allowed) {
    return json(429, { error: 'too many reports from this address, try again later' });
  }

  const item = await deps.getItem('items', { item_id: fields.item_id });
  if (!item || !ACCEPTING_REPORTS_STATUSES.includes(item.status)) {
    return json(404, { error: 'item not registered' });
  }

  const report = {
    report_id: deps.uuid(),
    item_id: fields.item_id,
    finder_name: fields.finder_name,
    finder_contact: fields.finder_contact,
    message: fields.message,
    status: 'new',
    created_at: new Date(deps.now()).toISOString(),
  };
  await deps.putItem('reports', report, null);
  log('info', 'report created', { report_id: report.report_id, item_id: fields.item_id });

  // Transition item from active -> reported on first report
  if (item.status === 'active') {
    await deps.updateItem('items', { item_id: fields.item_id }, { status: 'reported' });
    log('info', 'item status transitioned', { item_id: fields.item_id, from: 'active', to: 'reported' });
  }

  await notifyOwner(deps, item, report);

  return json(200, { ok: true });
}

function validateItemInput(body) {
  const item_label = sanitizeText(body.item_label ?? '', 200);
  const owner_email = sanitizeText(body.owner_email ?? '', 254);
  const owner_phone = sanitizeText(body.owner_phone ?? '', 20);
  const notify_email = body.notify_email !== false;
  const notify_sms = body.notify_sms === true;

  if (owner_email && !EMAIL_RE.test(owner_email)) {
    return { error: 'owner_email must be a valid email address' };
  }
  if (owner_phone && !PHONE_RE.test(owner_phone)) {
    return { error: 'owner_phone must be a valid phone number' };
  }
  if (notify_sms && !owner_phone) {
    return { error: 'owner_phone is required when notify_sms is enabled' };
  }

  return { item_label, owner_email, owner_phone, notify_email, notify_sms };
}

async function handleOwnerListItems(deps, ownerId) {
  const items = await deps.query('items', 'owner_id-index', {
    expression: 'owner_id = :owner_id',
    names: {},
    values: { ':owner_id': { S: ownerId } },
  }, false);
  return json(200, {
    items: items.map((item) => ({
      item_id: item.item_id,
      item_label: item.item_label || '',
      status: item.status || 'active',
      owner_email: item.owner_email || '',
      owner_phone: item.owner_phone || '',
      notify_email: item.notify_email !== false,
      notify_sms: item.notify_sms === true,
      created_at: item.created_at || '',
    })),
  });
}

async function handleOwnerCreateItem(deps, body, ownerId) {
  if (!body) {
    return json(400, { error: 'invalid JSON body' });
  }
  const fields = validateItemInput(body);
  if (fields.error) {
    return json(400, { error: fields.error });
  }

  const item_id = sanitizeText(body.item_id ?? '', 32);
  if (!ITEM_ID_RE.test(item_id)) {
    return json(400, { error: 'item_id must be 4-32 alphanumeric characters, hyphens, or underscores' });
  }

  const existing = await deps.getItem('items', { item_id });
  if (existing) {
    return json(409, { error: 'item_id already exists' });
  }

  const item = {
    item_id,
    owner_id: ownerId,
    item_label: fields.item_label,
    owner_email: fields.owner_email,
    ...(fields.owner_phone ? { owner_phone: fields.owner_phone } : {}),
    notify_email: fields.notify_email,
    notify_sms: fields.notify_sms,
    status: 'active',
    created_at: new Date(deps.now()).toISOString(),
  };
  await deps.putItem('items', item, 'attribute_not_exists(item_id)');
  log('info', 'item created', { item_id: item.item_id, owner_id: ownerId });

  return json(201, {
    item_id: item.item_id,
    item_label: item.item_label,
    status: item.status,
  });
}

async function handleOwnerGetItem(deps, itemId, ownerId) {
  if (!ITEM_ID_RE.test(itemId)) {
    return json(404, { error: 'item not found' });
  }
  const item = await deps.getItem('items', { item_id: itemId });
  if (!item || item.owner_id !== ownerId) {
    return json(404, { error: 'item not found' });
  }
  return json(200, {
    item_id: item.item_id,
    item_label: item.item_label || '',
    status: item.status || 'active',
    owner_email: item.owner_email || '',
    owner_phone: item.owner_phone || '',
    notify_email: item.notify_email !== false,
    notify_sms: item.notify_sms === true,
    created_at: item.created_at || '',
  });
}

async function handleOwnerUpdateItem(deps, itemId, body, ownerId) {
  if (!ITEM_ID_RE.test(itemId)) {
    return json(404, { error: 'item not found' });
  }
  if (!body) {
    return json(400, { error: 'invalid JSON body' });
  }

  const item = await deps.getItem('items', { item_id: itemId });
  if (!item || item.owner_id !== ownerId) {
    return json(404, { error: 'item not found' });
  }

  const updates = {};
  if (body.item_label !== undefined) {
    updates.item_label = sanitizeText(body.item_label, 200);
  }
  if (body.owner_email !== undefined) {
    const email = sanitizeText(body.owner_email, 254);
    if (email && !EMAIL_RE.test(email)) {
      return json(400, { error: 'owner_email must be a valid email address' });
    }
    updates.owner_email = email;
  }
  if (body.owner_phone !== undefined) {
    const phone = sanitizeText(body.owner_phone, 20);
    if (phone && !PHONE_RE.test(phone)) {
      return json(400, { error: 'owner_phone must be a valid phone number' });
    }
    updates.owner_phone = phone;
  }
  if (body.notify_email !== undefined) {
    updates.notify_email = body.notify_email === true;
  }
  if (body.notify_sms !== undefined) {
    updates.notify_sms = body.notify_sms === true;
  }
  if (body.status !== undefined) {
    if (!ITEM_STATUSES.includes(body.status)) {
      return json(400, { error: `status must be one of: ${ITEM_STATUSES.join(', ')}` });
    }
    updates.status = body.status;
  }

  if (Object.keys(updates).length === 0) {
    return json(400, { error: 'no valid fields to update' });
  }

  // Validate notify_sms requires owner_phone
  const newPhone = updates.owner_phone !== undefined ? updates.owner_phone : item.owner_phone;
  const newNotifySms = updates.notify_sms !== undefined ? updates.notify_sms : item.notify_sms;
  if (newNotifySms && !newPhone) {
    return json(400, { error: 'owner_phone is required when notify_sms is enabled' });
  }

  await deps.updateItem('items', { item_id: itemId }, updates);
  log('info', 'item updated', { item_id: itemId, updates: Object.keys(updates) });

  return json(200, { ok: true });
}

async function handleOwnerDeleteItem(deps, itemId, ownerId) {
  if (!ITEM_ID_RE.test(itemId)) {
    return json(404, { error: 'item not found' });
  }
  const item = await deps.getItem('items', { item_id: itemId });
  if (!item || item.owner_id !== ownerId) {
    return json(404, { error: 'item not found' });
  }
  await deps.updateItem('items', { item_id: itemId }, { status: 'disabled' });
  log('info', 'item deactivated', { item_id: itemId, owner_id: ownerId });
  return json(200, { ok: true });
}

async function handleOwnerListReports(deps, itemId, ownerId) {
  if (!ITEM_ID_RE.test(itemId)) {
    return json(404, { error: 'item not found' });
  }
  const item = await deps.getItem('items', { item_id: itemId });
  if (!item || item.owner_id !== ownerId) {
    return json(404, { error: 'item not found' });
  }

  const reports = await deps.query('reports', 'item_id-index', {
    expression: 'item_id = :item_id',
    names: {},
    values: { ':item_id': { S: itemId } },
  }, false); // newest first

  return json(200, {
    item_id: itemId,
    reports: reports.map((r) => ({
      report_id: r.report_id,
      finder_name: r.finder_name || '',
      finder_contact: r.finder_contact,
      message: r.message,
      status: r.status || 'new',
      created_at: r.created_at,
    })),
  });
}

async function handleOwnerUpdateReport(deps, reportId, body, ownerId) {
  if (!body) {
    return json(400, { error: 'invalid JSON body' });
  }
  if (body.status !== undefined) {
    if (!REPORT_STATUSES.includes(body.status)) {
      return json(400, { error: `status must be one of: ${REPORT_STATUSES.join(', ')}` });
    }
  }

  const report = await deps.getItem('reports', { report_id: reportId });
  if (!report) {
    return json(404, { error: 'report not found' });
  }

  const item = await deps.getItem('items', { item_id: report.item_id });
  if (!item || item.owner_id !== ownerId) {
    return json(404, { error: 'report not found' });
  }

  const updates = {};
  if (body.status !== undefined) {
    updates.status = body.status;
  }
  if (Object.keys(updates).length === 0) {
    return json(400, { error: 'no valid fields to update' });
  }

  await deps.updateItem('reports', { report_id: reportId }, updates);
  log('info', 'report updated', { report_id: reportId, updates: Object.keys(updates) });
  return json(200, { ok: true });
}

export function createHandler(deps) {
  return async function handler(event) {
    try {
      const method = event.requestContext?.http?.method || event.httpMethod || '';
      const path = event.rawPath || event.path || '';

      if (method === 'OPTIONS') {
        return { statusCode: 204, headers: { 'access-control-allow-origin': '*' }, body: '' };
      }

      const ownerId = getOwnerId(event);
      const isOwnerRoute = path.startsWith('/v1/owner/');
      if (isOwnerRoute && !ownerId) {
        return json(401, { error: 'authentication required' });
      }
      if (isOwnerRoute && ownerId) {
        const allowed = await checkRateLimit(deps, sourceIp(event), ownerId);
        if (!allowed) {
          return json(429, { error: 'too many requests, try again later' });
        }
      }

      if (method === 'GET') {
        const match = path.match(/^\/v1\/item\/([^/]+)\/?$/);
        if (match) {
          return await handleGetItem(deps, decodeURIComponent(match[1]));
        }
        // Owner routes
        if (/^\/v1\/owner\/items\/?$/.test(path)) {
          return await handleOwnerListItems(deps, ownerId);
        }
        const ownerItemMatch = path.match(/^\/v1\/owner\/items\/([^/]+)\/?$/);
        if (ownerItemMatch) {
          return await handleOwnerGetItem(deps, decodeURIComponent(ownerItemMatch[1]), ownerId);
        }
        const ownerReportsMatch = path.match(/^\/v1\/owner\/items\/([^/]+)\/reports\/?$/);
        if (ownerReportsMatch) {
          return await handleOwnerListReports(deps, decodeURIComponent(ownerReportsMatch[1]), ownerId);
        }
      }

      if (method === 'POST') {
        if (/^\/v1\/report\/?$/.test(path)) {
          const body = parseBody(event);
          return await handleReport(deps, body, sourceIp(event));
        }
        if (/^\/v1\/owner\/items\/?$/.test(path)) {
          const body = parseBody(event);
          return await handleOwnerCreateItem(deps, body, ownerId);
        }
      }

      if (method === 'PATCH') {
        const ownerItemMatch = path.match(/^\/v1\/owner\/items\/([^/]+)\/?$/);
        if (ownerItemMatch) {
          const body = parseBody(event);
          return await handleOwnerUpdateItem(deps, decodeURIComponent(ownerItemMatch[1]), body, ownerId);
        }
        const ownerReportMatch = path.match(/^\/v1\/owner\/reports\/([^/]+)\/?$/);
        if (ownerReportMatch) {
          const body = parseBody(event);
          return await handleOwnerUpdateReport(deps, decodeURIComponent(ownerReportMatch[1]), body, ownerId);
        }
      }

      if (method === 'DELETE') {
        const ownerItemMatch = path.match(/^\/v1\/owner\/items\/([^/]+)\/?$/);
        if (ownerItemMatch) {
          return await handleOwnerDeleteItem(deps, decodeURIComponent(ownerItemMatch[1]), ownerId);
        }
      }

      return json(404, { error: 'not found' });
    } catch (err) {
      log('error', 'unhandled error', { error: err.message, path, method });
      return json(500, { error: 'internal error' });
    }
  };
}

async function defaultDeps() {
  const { DynamoDBClient, GetItemCommand, PutItemCommand, UpdateItemCommand, QueryCommand, ConditionalCheckFailedException } =
    await import('@aws-sdk/client-dynamodb');
  const { SESv2Client, SendEmailCommand } = await import('@aws-sdk/client-sesv2');
  const { SNSClient, PublishCommand } = await import('@aws-sdk/client-sns');

  const ddb = new DynamoDBClient({});
  const ses = new SESv2Client({});
  const sns = new SNSClient({});

  const attr = (value) => {
    if (typeof value === 'string') return { S: value };
    if (typeof value === 'number') return { N: String(value) };
    if (typeof value === 'boolean') return { BOOL: value };
    if (value == null) return { NULL: true };
    throw new Error(`unsupported attribute type: ${typeof value}`);
  };
  const marshalItem = (item) =>
    Object.fromEntries(Object.entries(item).map(([k, v]) => [k, attr(v)]));
  const unmarshalItem = (av) =>
    Object.fromEntries(
      Object.entries(av).map(([k, v]) => [
        k,
        v.S !== undefined ? v.S : v.N !== undefined ? Number(v.N) : v.BOOL !== undefined ? v.BOOL : null,
      ])
    );

  const tableNames = {
    items: process.env.ITEMS_TABLE,
    reports: process.env.REPORTS_TABLE,
    rate: process.env.RATE_LIMIT_TABLE,
  };
  const missing = Object.entries(tableNames)
    .filter(([, value]) => !value)
    .map(([key]) => `tableNames.${key} (env var unset)`);
  if (missing.length > 0) {
    throw new Error(`configuration error, missing: ${missing.join(', ')}`);
  }

  return {
    now: () => Date.now(),
    uuid: () => crypto.randomUUID(),
    async getItem(table, key) {
      const res = await ddb.send(
        new GetItemCommand({ TableName: tableNames[table], Key: marshalItem(key), ConsistentRead: true })
      );
      return res.Item ? unmarshalItem(res.Item) : null;
    },
    async query(table, indexName, keyCondition, scanIndexForward = true) {
      const params = {
        TableName: tableNames[table],
        ...(indexName ? { IndexName: indexName } : {}),
        KeyConditionExpression: keyCondition.expression,
        ExpressionAttributeValues: keyCondition.values,
        ScanIndexForward: scanIndexForward,
      };
      if (keyCondition.names && Object.keys(keyCondition.names).length > 0) {
        params.ExpressionAttributeNames = keyCondition.names;
      }
      const res = await ddb.send(new QueryCommand(params));
      return (res.Items || []).map(unmarshalItem);
    },
    async scan(table) {
      const { ScanCommand } = await import('@aws-sdk/client-dynamodb');
      const res = await ddb.send(new ScanCommand({ TableName: tableNames[table] }));
      return (res.Items || []).map(unmarshalItem);
    },
    async putItem(table, item, condition) {
      try {
        await ddb.send(
          new PutItemCommand({
            TableName: tableNames[table],
            Item: marshalItem(item),
            ...(condition ? { ConditionExpression: condition } : {}),
          })
        );
        return true;
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException || err.name === 'ConditionalCheckFailedException') {
          return false;
        }
        throw err;
      }
    },
    async updateItem(table, key, updates) {
      const setExpressions = [];
      const expressionAttributeNames = {};
      const expressionAttributeValues = {};
      let counter = 0;
      for (const [k, v] of Object.entries(updates)) {
        const nameKey = `#n${counter}`;
        const valueKey = `:v${counter}`;
        setExpressions.push(`${nameKey} = ${valueKey}`);
        expressionAttributeNames[nameKey] = k;
        expressionAttributeValues[valueKey] = attr(v);
        counter++;
      }
      const res = await ddb.send(
        new UpdateItemCommand({
          TableName: tableNames[table],
          Key: marshalItem(key),
          UpdateExpression: `SET ${setExpressions.join(', ')}`,
          ExpressionAttributeNames: expressionAttributeNames,
          ExpressionAttributeValues: expressionAttributeValues,
        })
      );
      return res;
    },
    async increment(table, key, countAttr, expiresAt) {
      const res = await ddb.send(
        new UpdateItemCommand({
          TableName: tableNames[table],
          Key: marshalItem(key),
          UpdateExpression: 'ADD #c :one SET #e :ttl',
          ExpressionAttributeNames: { '#c': countAttr, '#e': 'expires_at' },
          ExpressionAttributeValues: { ':one': { N: '1' }, ':ttl': { N: String(expiresAt) } },
          ReturnValues: 'UPDATED_NEW',
        })
      );
      return Number(res.Attributes[countAttr].N);
    },
    async sendEmail({ to, subject, text }) {
      await ses.send(
        new SendEmailCommand({
          FromEmailAddress: process.env.SENDER_EMAIL,
          Destination: { ToAddresses: [to] },
          Content: {
            Simple: {
              Subject: { Data: subject, Charset: 'UTF-8' },
              Body: { Text: { Data: text, Charset: 'UTF-8' } },
            },
          },
        })
      );
    },
    async sendSms({ to, message }) {
      await sns.send(new PublishCommand({ PhoneNumber: to, Message: message }));
    },
  };
}

export const handler = async (event, context) => {
  try {
    const deps = await defaultDeps();
    return await createHandler(deps)(event, context);
  } catch (err) {
    log('error', 'failed to initialize dependencies', { error: err.message });
    return json(500, { error: 'internal error' });
  }
};

export default handler;
