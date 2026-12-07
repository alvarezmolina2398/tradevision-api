import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';

import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { getOpenAIClient } from '../src/services/openaiClient.js';
import { analyzeStoreImages } from '../src/services/storeAnalysisService.js';
import { calculateTraditionalFinancials } from '../src/services/traditionalFinancialEngine.js';

// img-3 repite exactamente los bytes de img-1.
const images = [
  { buffer: Buffer.from('shelf-a'), mimetype: 'image/png' },
  { buffer: Buffer.from('shelf-b'), mimetype: 'image/png' },
  { buffer: Buffer.from('shelf-a'), mimetype: 'image/png' },
];

const group = (overrides = {}) => ({
  id: 'group-1',
  zoneId: 'zone-1',
  name: 'Bebida gaseosa',
  category: 'Bebidas',
  presentation: 'Botella 500 ml',
  saleUnit: 'unidad',
  quantity: { minimum: 24, expected: 24, maximum: 24 },
  quantityStatus: 'counted',
  evidenceImageIds: ['img-1', 'img-2'],
  ambiguousOverlap: false,
  visiblePriceGTQ: null,
  evidenceNote: 'Mismo refrigerador en ambas fotografías.',
  ...overrides,
});

const baseVisual = () => ({
  businessMatch: 'match',
  observedProductType: 'Tienda de abarrotes',
  businessModel: 'retail',
  evidenceStatus: 'sufficient',
  zones: [{ id: 'zone-1', description: 'Refrigerador', imageIds: ['img-1', 'img-2'] }],
  inventoryGroups: [group()],
  unquantifiableGroups: [],
  workTools: [],
  visualScores: { cleanliness: 75, stocking: 65, organization: 80, visibility: 70 },
  limitations: [],
});

const price = (overrides = {}) => ({
  groupId: 'group-1',
  source: 'ai_knowledge',
  unitPrice: { minimum: 4.5, expected: 5, maximum: 5.5 },
  costBasis: 'unit_cost',
  unitAcquisitionCost: { minimum: 3.5, expected: 4, maximum: 4.5 },
  grossMarginRate: null,
  rationale: 'Referencia ilustrativa.',
  ...overrides,
});

const baseCommercial = (overrides = {}) => ({
  currency: 'GTQ',
  horizonDays: 30,
  prices: [price()],
  turnoverByCategory: [{
    category: 'bebidas',
    monthlyPercent: { minimum: 50, expected: 100, maximum: 150 },
    restockAssumed: true,
    rationale: 'Reposición de la misma mercancía.',
  }],
  demandReference: {
    operatingDays: 26,
    averageTicketGTQ: { minimum: 5, expected: 10, maximum: 15 },
    dailyTransactions: { minimum: 0.2, expected: 0.5, maximum: 1 },
    scope: 'visible_merchandise',
    rationale: 'Referencia del alcance analizado.',
  },
  expenses: {
    additionalVariableExpenseRate: 0.02,
    attributableFixedMonthlyGTQ: 5,
    allocationBasis: 'defensible',
    rationale: 'Asignación hipotética.',
  },
  workToolPrices: [],
  assumptions: ['El escenario favorable supone reposición.'],
  limitations: [],
  ...overrides,
});

const turnover = (monthlyPercent, restockAssumed = true) => [{
  category: 'Bebidas', monthlyPercent, restockAssumed, rationale: 'Rotación de prueba.',
}];

const approve = () => ({ decision: 'approve', issues: [], limitations: [] });

/** Mock de OpenAI que responde por nombre de esquema y registra cada solicitud. */
const setupAgents = (t, overrides = {}) => {
  const previousApiKey = config.openai.apiKey;
  config.openai.apiKey = 'traditional-v2-test-key';
  t.after(() => { config.openai.apiKey = previousApiKey; });

  const responses = {
    traditional_visual: baseVisual,
    traditional_commercial: () => baseCommercial(),
    traditional_commercial_review: () => baseCommercial(),
    traditional_audit: approve,
    business_flow_classification: () => ({ flow: 'traditional', reason: 'Tienda' }),
    ...overrides,
  };
  const calls = [];
  t.mock.method(getOpenAIClient().chat.completions, 'create', async (request) => {
    const name = request.response_format.json_schema.name;
    calls.push({ name, request });
    const responder = responses[name];
    assert.ok(responder, `Llamada inesperada al esquema ${name}`);
    const value = await responder(calls.filter((call) => call.name === name).length);
    if (value instanceof Error) throw value;
    return { choices: [{ message: { content: JSON.stringify(value) } }] };
  });
  const count = (name) => calls.filter((call) => call.name === name).length;
  return { calls, count };
};

const run = (options = {}, observations = '') =>
  analyzeStoreImages(images, 'Tienda de abarrotes', observations, { engine: 'v2', ...options });

test('v2 deduplicates images, isolates agents and reproduces the reference scenario (T01/T16/T22)', async (t) => {
  const { calls, count } = setupAgents(t);
  const details = await run();

  const visualRequest = calls.find((call) => call.name === 'traditional_visual').request;
  assert.equal(JSON.stringify(visualRequest.messages).match(/data:image/g).length, 2);
  for (const { name, request } of calls.filter((call) => call.name !== 'traditional_visual')) {
    assert.doesNotMatch(JSON.stringify(request.messages), /image_url|data:image/, `${name} no debe recibir imágenes`);
  }
  assert.equal(count('traditional_commercial_review'), 0);

  assert.equal(details.estimatedInventoryValue, 120);
  assert.deepEqual(details.inventoryItems, [
    { name: 'Bebida gaseosa, Botella 500 ml', quantity: 24, unitPrice: 5, subtotal: 120 },
  ]);
  assert.deepEqual(details.visibleInventoryRange, { minimum: 108, expected: 120, maximum: 132 });
  assert.deepEqual(
    [details.estimatedMinimumRevenue, details.estimatedExpectedRevenue, details.estimatedMaximumRevenue],
    [60, 120, 180]
  );
  assert.equal(details.estimatedMonthlyExpenses, 103.4);
  assert.equal(details.estimatedMonthlyProfit, 16.6);
  assert.equal(details.estimatedAverageTicket, 10);
  assert.deepEqual(details.inventoryConsumptionScenarios.maximum, {
    monthlyConsumptionPercentage: 150, monthlyInventoryConsumedValue: 180, coverageDays: 20,
  });
  assert.deepEqual(
    scenarioValues(details, 'costOfGoodsSold'),
    [48, 96, 144],
    'El costo de ventas acompaña la rotación'
  );
  assert.deepEqual(scenarioValues(details, 'operatingProfit'), [5.8, 16.6, 27.4]);
  assert.deepEqual(scenarioValues(details, 'revenueWithoutRestock'), [60, 120, 120]);
  assert.equal(details.overallStoreScore, 73);

  const metadata = details.analysisMetadata;
  assert.deepEqual(metadata.evidence, {
    originalImages: 3, uniqueImages: 2, consolidatedGroups: 1, valuedGroups: 1, unvaluedGroups: 0, ambiguousOverlapGroups: 0,
  });
  assert.equal(metadata.auditStatus, 'approved');
  assert.equal(metadata.demandCheck, 'consistent');
  assert.equal(metadata.restockRemoved, false);
  assert.equal(metadata.metricStatus.revenue, 'estimated');
  assert.deepEqual(metadata.priceSources, ['ai_knowledge']);
});

function scenarioValues(details, field) {
  return ['minimum', 'expected', 'maximum'].map((scenario) => details.financialScenarios[scenario][field]);
}

test('single_stock never projects above the visible stock (T17)', async (t) => {
  const { count } = setupAgents(t);
  const details = await run({ projectionMode: 'single_stock' });

  assert.equal(count('traditional_commercial_review'), 1);
  assert.equal(count('traditional_audit'), 2);
  assert.deepEqual(scenarioValues(details, 'revenue'), [60, 120, 120]);
  assert.equal(details.analysisMetadata.restockRemoved, true);
  assert.equal(details.analysisMetadata.confidence, 'low');
});

test('unsupported restock is revised once; unresolved restock is capped (T18/T32)', async (t) => {
  await t.test('revision fixes the turnover', async (t) => {
    const { count, calls } = setupAgents(t, {
      traditional_commercial: () => baseCommercial({ turnoverByCategory: turnover({ minimum: 50, expected: 100, maximum: 150 }, false) }),
      traditional_commercial_review: () => baseCommercial({ turnoverByCategory: turnover({ minimum: 50, expected: 80, maximum: 100 }, false) }),
    });
    const details = await run();
    assert.equal(count('traditional_commercial_review'), 1);
    const reviewText = calls.find((call) => call.name === 'traditional_commercial_review').request.messages[1].content;
    assert.match(reviewText, /UNSUPPORTED_RESTOCK/);
    assert.deepEqual(scenarioValues(details, 'revenue'), [60, 96, 120]);
    assert.equal(details.analysisMetadata.auditStatus, 'approved_after_revision');
  });

  await t.test('auditor unavailable degrades restock instead of failing', async (t) => {
    setupAgents(t, {
      traditional_audit: () => new Error('timeout'),
      traditional_commercial: () => baseCommercial({
        demandReference: { ...baseCommercial().demandReference, averageTicketGTQ: null },
      }),
    });
    const details = await run();
    assert.deepEqual(scenarioValues(details, 'revenue'), [60, 120, 120]);
    assert.equal(details.analysisMetadata.auditStatus, 'unavailable');
    assert.equal(details.analysisMetadata.confidence, 'low');
  });

  await t.test('balanced keeps restock without auditor only when demand is consistent', async (t) => {
    setupAgents(t, { traditional_audit: () => new Error('timeout') });
    const details = await run();
    assert.equal(details.analysisMetadata.demandCheck, 'consistent');
    assert.equal(details.analysisMetadata.restockRemoved, false);
    assert.equal(details.analysisMetadata.confidence, 'low');
    const strict = await run({ validationPolicy: 'strict' });
    assert.equal(strict.analysisMetadata.restockRemoved, true);
  });

  await t.test('a failed re-audit keeps the first audit findings', async (t) => {
    const { count } = setupAgents(t, {
      traditional_audit: (callNumber) => (callNumber === 1
        ? {
          decision: 'revise',
          issues: [{
            code: 'UNIT_MISMATCH', severity: 'high', targetType: 'price', targetId: 'group-1',
            reason: 'Precio por paquete usado como unitario.', action: 'Corregir la unidad.',
          }],
          limitations: [],
        }
        : new Error('timeout')),
    });
    const details = await run();
    assert.equal(count('traditional_audit'), 2);
    assert.equal(details.estimatedInventoryValue, 0);
    assert.deepEqual(details.analysisMetadata.unvaluedGroups.map(({ reason }) => reason), ['audit-unresolved-price']);
    assert.equal(details.analysisMetadata.auditStatus, 'unavailable');
  });
});

test('category labels differing only in case or accents share one turnover', async (t) => {
  const { calls } = setupAgents(t, {
    traditional_visual: () => ({
      ...baseVisual(),
      inventoryGroups: [group(), group({ id: 'group-2', category: 'bébidas', presentation: 'Lata 355 ml' })],
    }),
    traditional_commercial: () => baseCommercial({
      prices: [price(), price({ groupId: 'group-2' })],
      turnoverByCategory: [
        ...turnover({ minimum: 50, expected: 100, maximum: 150 }),
        ...turnover({ minimum: 50, expected: 100, maximum: 150 }).map((entry) => ({ ...entry, category: 'bebidas' })),
      ],
    }),
  });
  const details = await run();

  const payload = calls.find((call) => call.name === 'traditional_commercial').request.messages[1].content;
  assert.deepEqual(JSON.parse(payload.slice(payload.indexOf('{'))).categories, ['Bebidas']);
  assert.equal(details.estimatedInventoryValue, 240);
  assert.equal(details.estimatedExpectedRevenue, 240);
});

test('unordered turnover is never silently reordered (T19)', async (t) => {
  const { count } = setupAgents(t, {
    traditional_commercial: () => baseCommercial({ turnoverByCategory: turnover({ minimum: 150, expected: 50, maximum: 100 }) }),
    traditional_commercial_review: () => baseCommercial({ turnoverByCategory: turnover({ minimum: 150, expected: 50, maximum: 100 }) }),
  });
  const details = await run();

  assert.equal(count('traditional_commercial_review'), 1);
  assert.equal(details.financialScenarios, null);
  assert.equal(details.estimatedExpectedRevenue, 0);
  assert.equal(details.estimatedInventoryValue, 120);
  assert.equal(details.analysisMetadata.metricStatus.revenue, 'insufficient_evidence');
  assert.equal(details.analysisMetadata.metricStatus.inventory, 'estimated');
});

test('commercial agent cannot add inventory and invalid prices exclude only their group (T11/T31)', async (t) => {
  const visual = () => ({
    ...baseVisual(),
    inventoryGroups: [group(), group({ id: 'group-2', name: 'Galletas', category: 'Snacks', presentation: 'Paquete' })],
  });
  const commercial = () => baseCommercial({
    prices: [
      price(),
      price({ groupId: 'group-2', unitPrice: { minimum: 3, expected: -1, maximum: 4 } }),
      price({ groupId: 'group-99', unitPrice: { minimum: 1000, expected: 1000, maximum: 1000 } }),
    ],
    turnoverByCategory: [
      ...turnover({ minimum: 50, expected: 100, maximum: 150 }),
      { category: 'Snacks', monthlyPercent: { minimum: 20, expected: 40, maximum: 60 }, restockAssumed: false, rationale: '' },
    ],
  });
  const { count } = setupAgents(t, {
    traditional_visual: visual,
    traditional_commercial: commercial,
    traditional_commercial_review: commercial,
  });
  const details = await run();

  assert.equal(count('traditional_commercial_review'), 1);
  assert.equal(details.estimatedInventoryValue, 120);
  assert.deepEqual(details.inventoryItems.map((item) => item.name), ['Bebida gaseosa, Botella 500 ml']);
  assert.deepEqual(
    details.analysisMetadata.unvaluedGroups.map(({ id, reason }) => [id, reason]),
    [['group-2', 'invalid-price-range']]
  );
  assert.equal(details.analysisMetadata.metricStatus.inventory, 'partial');
  assert.equal(details.estimatedExpectedRevenue, 120);
});

test('service business without merchandise does not estimate service sales (T13)', async (t) => {
  const { count } = setupAgents(t, {
    traditional_visual: () => ({
      ...baseVisual(),
      observedProductType: 'Barbería',
      businessModel: 'service',
      inventoryGroups: [],
      workTools: [{ id: 'tool-1', description: 'Silla de barbero', quantity: 2, evidenceImageIds: ['img-1'] }],
      visualScores: { cleanliness: 80, stocking: null, organization: 70, visibility: null },
    }),
    traditional_commercial: () => baseCommercial({
      prices: [], turnoverByCategory: [],
      workToolPrices: [{ toolId: 'tool-1', unitPrice: 1500, source: 'ai_knowledge' }],
    }),
  });
  const details = await run();

  assert.equal(count('traditional_audit'), 0);
  assert.equal(details.estimatedExpectedRevenue, 0);
  assert.equal(details.estimatedAverageTicket, 0, 'No se reporta ticket de servicios');
  assert.equal(details.financialScenarios, null);
  assert.equal(details.analysisMetadata.metricStatus.revenue, 'not_applicable');
  assert.equal(details.analysisMetadata.metricStatus.scores, 'partial');
  assert.deepEqual(details.analysisMetadata.excludedScoreDimensions, ['stocking', 'visibility']);
  assert.equal(details.overallStoreScore, 75);
  assert.equal(details.estimatedWorkToolsValue, 3000);
  assert.deepEqual(details.workTools, [
    { description: 'Silla de barbero', quantity: 2, unitPrice: 1500, approximatePrice: 3000 },
  ]);
});

test('edge economics: zero turnover, losses, unknown fixed costs and unknown ticket (T20/T21/T23/T24)', async (t) => {
  await t.test('zero turnover has no coverage', async (t) => {
    setupAgents(t, {
      traditional_commercial: () => baseCommercial({ turnoverByCategory: turnover({ minimum: 0, expected: 0, maximum: 0 }) }),
      traditional_commercial_review: () => baseCommercial({ turnoverByCategory: turnover({ minimum: 0, expected: 0, maximum: 0 }) }),
    });
    const details = await run();
    assert.equal(details.estimatedExpectedRevenue, 0);
    assert.equal(details.financialScenarios.expected.coverageDays, null);
    assert.equal(details.estimatedInventoryCoverageDays, 0);
    assert.equal(details.analysisMetadata.metricStatus.coverage, 'no_turnover');
  });

  await t.test('losses are reported, never forced positive', async (t) => {
    setupAgents(t, {
      traditional_commercial: () => baseCommercial({
        expenses: { additionalVariableExpenseRate: 0.02, attributableFixedMonthlyGTQ: 500, allocationBasis: 'defensible', rationale: '' },
      }),
    });
    const details = await run();
    assert.equal(details.financialScenarios.expected.operatingProfit, -478.4);
    assert.equal(details.estimatedMonthlyProfit, -478.4);
  });

  await t.test('non-attributable fixed costs leave operating profit unknown', async (t) => {
    setupAgents(t, {
      traditional_commercial: () => baseCommercial({
        expenses: { additionalVariableExpenseRate: 0.02, attributableFixedMonthlyGTQ: null, allocationBasis: 'not_defensible', rationale: '' },
      }),
    });
    const details = await run();
    assert.equal(details.financialScenarios.expected.operatingProfit, null);
    assert.equal(details.financialScenarios.expected.grossProfit, 24);
    assert.equal(details.estimatedMonthlyProfit, 0);
    assert.equal(details.analysisMetadata.metricStatus.profit, 'insufficient_evidence');
  });

  await t.test('unknown ticket skips the demand cross-check without dropping restock (balanced)', async (t) => {
    setupAgents(t, {
      traditional_commercial: () => baseCommercial({
        demandReference: { ...baseCommercial().demandReference, averageTicketGTQ: null },
      }),
    });
    const details = await run();
    assert.equal(details.financialScenarios.expected.impliedDailyTransactions, null);
    assert.equal(details.analysisMetadata.demandCheck, 'unavailable');
    assert.equal(details.analysisMetadata.validationPolicy, 'balanced');
    assert.equal(details.analysisMetadata.restockRemoved, false);
    assert.equal(details.estimatedMaximumRevenue, 180);
    assert.equal(details.analysisMetadata.confidence, 'medium');
    assert.equal(details.analysisMetadata.metricStatus.ticket, 'insufficient_evidence');
    assert.ok(details.analysisMetadata.limitations.some((item) => /contrastar la rotación/.test(item)));
  });

  await t.test('strict policy removes restock without a demand cross-check', async (t) => {
    setupAgents(t, {
      traditional_commercial: () => baseCommercial({
        demandReference: { ...baseCommercial().demandReference, averageTicketGTQ: null },
      }),
    });
    const details = await run({ validationPolicy: 'strict' });
    assert.equal(details.analysisMetadata.restockRemoved, true, 'Sin contraste de demanda no hay reposición');
    assert.equal(details.estimatedMaximumRevenue, 120);
    assert.equal(details.analysisMetadata.confidence, 'low');
  });

  await t.test('balanced keeps restock when the audit only raises medium issues', async (t) => {
    const revise = () => ({
      decision: 'revise',
      issues: [{
        code: 'IMPLAUSIBLE_TURNOVER', severity: 'medium', targetType: 'turnover', targetId: 'bebidas',
        reason: 'La rotación podría ser algo alta.', action: 'Revisar la rotación.',
      }],
      limitations: [],
    });
    setupAgents(t, { traditional_audit: revise });
    const balanced = await run();
    assert.equal(balanced.analysisMetadata.restockRemoved, false);
    assert.equal(balanced.estimatedMaximumRevenue, 180);
    assert.ok(balanced.analysisMetadata.warnings.some((item) => /podría ser algo alta/.test(item)));

    const strict = await run({ validationPolicy: 'strict' });
    assert.equal(strict.analysisMetadata.restockRemoved, true);
    assert.equal(strict.estimatedMaximumRevenue, 120);
  });
});

test('visual scores never change inventory, revenue or costs (T29)', async (t) => {
  let scores = { cleanliness: 90, stocking: 90, organization: 90, visibility: 90 };
  setupAgents(t, { traditional_visual: () => ({ ...baseVisual(), visualScores: scores }) });
  const high = await run();
  scores = { cleanliness: 5, stocking: 5, organization: 5, visibility: 5 };
  const low = await run();

  assert.deepEqual(low.financialScenarios, high.financialScenarios);
  assert.deepEqual(low.visibleInventoryRange, high.visibleInventoryRange);
  assert.deepEqual([low.overallStoreScore, high.overallStoreScore], [5, 90]);
});

test('subtotals and totals reconcile exactly to cents (T25)', () => {
  const result = calculateTraditionalFinancials({
    groups: [
      { id: 'a', category: 'x', quantity: { minimum: 3, expected: 3, maximum: 3 }, unitPrice: { minimum: 0.1, expected: 0.1, maximum: 0.1 }, unitCost: 0.07 },
      { id: 'b', category: 'x', quantity: { minimum: 7, expected: 7, maximum: 7 }, unitPrice: { minimum: 1.15, expected: 1.15, maximum: 1.15 }, unitCost: 1 },
      { id: 'c', category: 'y', quantity: { minimum: 1.5, expected: 1.5, maximum: 1.5 }, unitPrice: { minimum: 2.335, expected: 2.335, maximum: 2.335 }, unitCost: null },
    ],
    turnover: new Map([['x', { minimum: 33, expected: 33, maximum: 33 }], ['y', { minimum: 10, expected: 10, maximum: 10 }]]),
    demand: { operatingDays: 0, averageTicket: 0 },
    expenses: { variableRate: null, fixedMonthly: null },
  });

  assert.deepEqual(result.items.map((item) => item.subtotal), [0.3, 8.05, 3.5]);
  assert.equal(result.inventory.expected, 11.85);
  assert.equal(result.scenarios.expected.costOfGoodsSold, null);
  assert.equal(result.scenarios.expected.impliedDailyTransactions, null);
  assert.ok(Object.values(result.scenarios.expected).every((value) => value === null || Number.isFinite(value)));
});

test('traditional v2 never imports MAGA or crop modules (T30)', async () => {
  const directory = new URL('../src/services/', import.meta.url);
  const files = (await readdir(directory)).filter((file) => file.startsWith('traditional'));
  assert.ok(files.length >= 8);
  for (const file of files) {
    const source = await readFile(new URL(file, directory), 'utf8');
    assert.doesNotMatch(source, /from '\.\/(maga|crop)/, `${file} no debe depender de MAGA ni de Crop`);
  }
});

const multipartBody = (count = 1) => Buffer.from([
  '--store-test',
  'Content-Disposition: form-data; name="productType"',
  '',
  'Tienda de abarrotes',
  ...Array.from({ length: count }, (_, index) => [
    '--store-test',
    `Content-Disposition: form-data; name="images"; filename="store-${index}.png"`,
    'Content-Type: image/png',
    '',
    `store-image-${index}`,
  ]).flat(),
  '--store-test--',
  '',
].join('\r\n'));

test('HTTP: v2 serialization, specific 422 reasons and v1 rollback (T27/T28/T34)', async (t) => {
  const previousApiKey = config.apiKey;
  const previousMongoUri = config.persistence.mongoUri;
  config.persistence.mongoUri = '';
  const previousEngine = config.traditional.engine;
  config.apiKey = 'traditional-http-key';
  t.after(() => {
    config.apiKey = previousApiKey;
    config.persistence.mongoUri = previousMongoUri;
    config.traditional.engine = previousEngine;
  });

  let visual = baseVisual;
  const { count } = setupAgents(t, {
    traditional_visual: () => visual(),
    traditional_commercial: () => baseCommercial({
      expenses: { additionalVariableExpenseRate: null, attributableFixedMonthlyGTQ: null, allocationBasis: 'not_defensible', rationale: '' },
    }),
    store_analysis: () => ({
      matchesExpectedProductType: true,
      estimatedMinimumRevenue: 1,
      estimatedExpectedRevenue: 2,
      estimatedMaximumRevenue: 3,
      estimatedAverageTicket: 5,
      estimatedInventoryValue: 0,
      monthlyInventoryConsumptionPercentages: { minimum: 0, expected: 0, maximum: 0 },
      inventoryItems: [],
      estimatedWorkToolsValue: 0,
      workTools: [],
      estimatedMonthlyExpenses: 1,
      estimatedMonthlyProfit: 1,
      productType: 'Tienda',
      cleanlinessScore: 50,
      stockingScore: 50,
      organizationScore: 50,
      visibilityScore: 50,
      overallStoreScore: 50,
    }),
  });

  const app = await buildApp({ logger: false });
  t.after(() => app.close());
  await app.ready();
  const analyze = () => app.inject({
    method: 'POST',
    url: '/analyze',
    headers: { 'x-api-key': config.apiKey, 'content-type': 'multipart/form-data; boundary=store-test' },
    payload: multipartBody(2),
  });

  config.traditional.engine = 'v2';
  let response = await analyze();
  assert.equal(response.statusCode, 200);
  let body = response.json();
  assert.equal(body.businessFlow, 'traditional');
  assert.equal(body.details.estimatedExpectedRevenue, 120);
  assert.equal(body.details.financialScenarios.expected.operatingProfit, null);
  assert.equal(body.details.financialScenarios.expected.additionalVariableExpenses, null);
  assert.equal(body.details.analysisMetadata.engineVersion, 'v2');
  assert.equal(body.details.analysisMetadata.metricStatus.expenses, 'insufficient_evidence');

  visual = () => ({ ...baseVisual(), businessMatch: 'mismatch' });
  response = await analyze();
  assert.equal(response.statusCode, 422);
  assert.equal(response.json().error, 'ProductTypeMismatch');

  visual = () => ({ ...baseVisual(), businessMatch: 'insufficient_evidence' });
  response = await analyze();
  assert.equal(response.statusCode, 422);
  assert.equal(response.json().error, 'INSUFFICIENT_VISUAL_EVIDENCE');

  config.traditional.engine = 'v1';
  response = await analyze();
  assert.equal(response.statusCode, 200);
  body = response.json();
  assert.equal(body.details.estimatedExpectedRevenue, 2);
  assert.equal(body.details.analysisMetadata, undefined);
  assert.equal(count('store_analysis'), 1);
});
