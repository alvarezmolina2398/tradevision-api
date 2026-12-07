import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { MongoClient } from 'mongodb';
import { S3Client } from '@aws-sdk/client-s3';

import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createAnalysisPersistence } from '../src/services/analysisPersistenceService.js';
import { getOpenAIClient } from '../src/services/openaiClient.js';

const settings = {
  mongoUri: 'mongodb://localhost:27017',
  database: 'metaGQA',
  collection: 'genesis_estimator',
  timeoutMs: 100,
  maxPending: 2,
  s3: {
    region: 'us-east-1',
    bucket: 'test-images',
    accessKeyId: 'test-key',
    secretAccessKey: 'test-secret',
  },
};

const job = (requestId = 'test-request') => ({
  requestId,
  receivedAt: new Date('2026-01-01T00:00:00Z'),
  completedAt: new Date('2026-01-01T00:00:01Z'),
  request: {
    productType: 'Tienda',
    specialObservations: 'Area rural',
    images: [{ filename: '../test.png', mimetype: 'image/png', buffer: Buffer.from('image') }],
  },
  statusCode: 200,
  payload: JSON.stringify({ status: true, details: { estimatedInventoryValue: 20 } }),
});

const fixture = (overrides = {}) => {
  const documents = [];
  const updates = [];
  const uploads = [];
  const errors = [];
  const warnings = [];
  let closed = false;
  let destroyed = false;
  const collection = {
    async insertOne(document, options) {
      assert.ok(options.signal instanceof AbortSignal);
      documents.push(structuredClone(document));
    },
    async updateOne(filter, update, options) {
      assert.ok(options.signal instanceof AbortSignal);
      updates.push({ filter, update: structuredClone(update) });
    },
    ...overrides.collection,
  };
  const mongoClient = {
    db(database) {
      assert.equal(database, 'metaGQA');
      return {
        collection(name) {
          assert.equal(name, 'genesis_estimator');
          return collection;
        },
      };
    },
    async close() { closed = true; },
  };
  const s3Client = {
    async send(command, options) {
      assert.ok(options.abortSignal instanceof AbortSignal);
      uploads.push(command.input);
      await overrides.upload?.(command);
    },
    destroy() { destroyed = true; },
  };
  const logger = {
    error(...args) { errors.push(args); },
    warn(...args) { warnings.push(args); },
  };
  return {
    documents, updates, uploads, errors, warnings, mongoClient, s3Client, logger,
    isClosed: () => closed && destroyed,
    service: createAnalysisPersistence({
      settings: { ...settings, ...overrides.settings },
      logger, mongoClient, s3Client,
    }),
  };
};

test('persists response before private S3 uploads and drains pending work on close', async () => {
  const f = fixture({ upload: async () => { assert.equal(f.documents.length, 1); } });
  const input = job();
  f.service.enqueue(input);
  assert.equal(f.documents.length, 0);
  await f.service.close();
  assert.equal(f.documents.length, 1);
  const document = f.documents[0];
  assert.deepEqual(document.response, { statusCode: 200, body: JSON.parse(input.payload) });
  assert.equal(document.durationMs, 1000);
  assert.equal(document.request.productType, 'Tienda');
  assert.equal(document.request.specialObservations, 'Area rural');
  assert.equal(document.request.images[0].status, 'pending');
  assert.equal(document.request.images[0].buffer, undefined);
  const image = f.updates[0].update.$set['request.images'][0];
  assert.equal(image.status, 'uploaded');
  assert.equal(image.size, 5);
  assert.equal(image.bucket, settings.s3.bucket);
  assert.match(image.key, /^genesis_estimator\/[^/]+\/0$/);
  assert.deepEqual(f.uploads[0].Body, input.request.images[0].buffer);
  assert.equal(f.uploads[0].ContentType, 'image/png');
  assert.equal(f.uploads[0].ACL, undefined);
  assert.deepEqual(f.updates[0].filter, { _id: document._id });
  assert.ok(f.isClosed());
});

test('S3 failure is recorded per image without losing the response or other uploads', async () => {
  let attempt = 0;
  const f = fixture({
    upload: async () => {
      if (++attempt === 1) throw Object.assign(new Error('private data'), { code: 'AccessDenied' });
    },
  });
  const input = job();
  input.request.images.push({ ...input.request.images[0], filename: 'second.png' });
  f.service.enqueue(input);
  await f.service.close();
  assert.equal(f.documents.length, 1);
  assert.deepEqual(f.updates[0].update.$set['request.images'].map((image) => image.status),
    ['failed', 'uploaded']);
  assert.equal(f.errors[0][0].errorCode, 'AccessDenied');
  assert.doesNotMatch(JSON.stringify(f.errors), /private data/);
});

test('MongoDB failure does not upload orphan images and the worker continues', async () => {
  let attempt = 0;
  const f = fixture({
    collection: {
      async insertOne() {
        if (++attempt === 1) throw new Error('private connection string');
      },
    },
  });
  f.service.enqueue(job('first'));
  f.service.enqueue(job('second'));
  await f.service.close();
  assert.equal(attempt, 2);
  assert.equal(f.uploads.length, 1);
  assert.equal(f.errors[0][0].requestId, 'first');
  assert.doesNotMatch(JSON.stringify(f.errors), /private connection string/);
});

test('limits queued jobs including the active write without blocking enqueue', async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const f = fixture({ collection: { insertOne: () => blocked } });
  f.service.enqueue(job('active'));
  await setImmediate();
  f.service.enqueue(job('queued'));
  f.service.enqueue(job('dropped'));
  assert.equal(f.errors.length, 1);
  assert.equal(f.errors[0][0].requestId, 'dropped');
  release();
  await f.service.close();
  assert.equal(f.uploads.length, 2);
  f.service.enqueue(job('after-close'));
  assert.equal(f.errors[1][0].requestId, 'after-close');
});

test('caps retained image bytes even when the job count has room', async () => {
  const f = fixture({ settings: { maxPending: 20 } });
  const first = job('fits');
  // Reuse a real buffer to exercise the byte limit without allocating 140 MiB.
  const buffer = Buffer.alloc(10 * 1024 * 1024);
  first.request.images = Array.from({ length: 10 }, () => ({
    filename: 'large.png', mimetype: 'image/png', buffer,
  }));
  const second = job('too-large');
  second.request.images = first.request.images.slice(0, 3);
  f.service.enqueue(first);
  f.service.enqueue(second);
  assert.equal(f.errors[0][0].requestId, 'too-large');
  await f.service.close();
  assert.equal(f.documents.length, 1);
});

test('missing S3 configuration keeps metadata; missing MongoDB explicitly disables persistence', async () => {
  const f = fixture({ settings: { s3: { ...settings.s3, bucket: '' } } });
  f.service.enqueue(job());
  await f.service.close();
  assert.equal(f.documents[0].request.images[0].status, 'not_configured');
  assert.equal(f.uploads.length, 0);
  assert.equal(f.warnings.length, 1);
  const disabled = fixture({ settings: { mongoUri: '' } });
  disabled.service.enqueue(job());
  await disabled.service.close();
  assert.equal(disabled.documents.length, 0);
  assert.equal(disabled.warnings.length, 1);
});

const multipartBody = Buffer.from([
  '--history',
  'Content-Disposition: form-data; name="productType"', '', ' Tienda ',
  '--history',
  'Content-Disposition: form-data; name="specialObservations"', '', ' Area rural ',
  '--history',
  'Content-Disposition: form-data; name="images"; filename="store.png"',
  'Content-Type: image/png', '', 'mock-image',
  '--history--', '',
].join('\r\n'));

test('HTTP returns the serialized response while MongoDB is still blocked, and records errors too', async (t) => {
  const previous = {
    persistence: config.persistence,
    apiKey: config.apiKey,
    openaiKey: config.openai.apiKey,
    engine: config.traditional.engine,
  };
  config.persistence = settings;
  config.apiKey = 'http-test-key';
  config.openai.apiKey = 'openai-test-key';
  config.traditional.engine = 'v1';
  t.after(() => {
    config.persistence = previous.persistence;
    config.apiKey = previous.apiKey;
    config.openai.apiKey = previous.openaiKey;
    config.traditional.engine = previous.engine;
  });

  let failAnalysis = false;
  t.mock.method(getOpenAIClient().chat.completions, 'create', async (request) => {
    if (failAnalysis) throw new Error('upstream failure');
    const classification = request.response_format.json_schema.name === 'business_flow_classification';
    const content = classification ? { flow: 'traditional', reason: 'Tienda' } : {
      matchesExpectedProductType: true,
      productType: 'Tienda',
      estimatedInventoryValue: 0,
      inventoryItems: [],
      workTools: [],
      monthlyInventoryConsumptionPercentages: { minimum: 0, expected: 0, maximum: 0 },
      internalField: 'must not be persisted',
    };
    return { choices: [{ message: { content: JSON.stringify(content) } }] };
  });

  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const f = fixture({ collection: {
    async insertOne(document) {
      await blocked;
      f.documents.push(structuredClone(document));
    },
  } });
  t.mock.method(MongoClient.prototype, 'db', f.mongoClient.db);
  t.mock.method(MongoClient.prototype, 'close', f.mongoClient.close);
  t.mock.method(S3Client.prototype, 'send', f.s3Client.send);
  t.mock.method(S3Client.prototype, 'destroy', f.s3Client.destroy);
  const app = await buildApp({ logger: false });
  t.after(async () => { release(); await app.close(); await f.service.close(); });

  const response = await app.inject({
    method: 'POST', url: '/analyze',
    headers: {
      'x-api-key': config.apiKey,
      'content-type': 'multipart/form-data; boundary=history',
    },
    payload: multipartBody,
  });
  assert.equal(response.statusCode, 200);
  assert.equal(f.documents.length, 0);
  failAnalysis = true;
  const failure = await app.inject({
    method: 'POST', url: '/analyze',
    headers: {
      'x-api-key': config.apiKey,
      'content-type': 'multipart/form-data; boundary=history',
    },
    payload: multipartBody,
  });
  assert.equal(failure.statusCode, 502);
  release();
  await app.close();
  assert.equal(f.documents.length, 2);
  assert.deepEqual(f.documents[0].response, { statusCode: 200, body: response.json() });
  assert.equal(f.documents[0].response.body.details.internalField, undefined);
  assert.deepEqual(f.documents[1].response, { statusCode: 502, body: failure.json() });
  assert.equal(f.documents[0].request.productType, 'Tienda');
  assert.equal(f.documents[0].request.specialObservations, 'Area rural');
  assert.equal(f.uploads[0].Body.toString(), 'mock-image');
  assert.doesNotMatch(JSON.stringify(f.documents), /http-test-key|openai-test-key/);
});

test('HTTP validation and authentication errors are recorded without auth headers', async (t) => {
  const previousSettings = config.persistence;
  const previousApiKey = config.apiKey;
  config.persistence = { ...settings, s3: { ...settings.s3, bucket: '' } };
  config.apiKey = 'http-test-key';
  t.after(() => {
    config.persistence = previousSettings;
    config.apiKey = previousApiKey;
  });
  const f = fixture();
  t.mock.method(MongoClient.prototype, 'db', f.mongoClient.db);
  t.mock.method(MongoClient.prototype, 'close', f.mongoClient.close);
  const app = await buildApp({ logger: false });
  t.after(async () => { await app.close(); await f.service.close(); });
  const badRequest = await app.inject({
    method: 'POST', url: '/analyze', headers: { 'x-api-key': config.apiKey },
  });
  const unauthorized = await app.inject({ method: 'POST', url: '/analyze' });
  assert.equal(badRequest.statusCode, 400);
  assert.equal(unauthorized.statusCode, 401);
  await app.close();
  assert.deepEqual(f.documents.map((document) => document.response),
    [{ statusCode: 400, body: badRequest.json() }, { statusCode: 401, body: unauthorized.json() }]);
  assert.doesNotMatch(JSON.stringify(f.documents), /http-test-key/);
});
