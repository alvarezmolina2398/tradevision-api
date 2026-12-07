import assert from 'node:assert/strict';
import test from 'node:test';

import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { analyzeCropImages } from '../src/services/cropAnalysisService.js';
import { resolveCommercialUnit } from '../src/services/cropCalculationService.js';
import { normalizeCropContext, parseAreaFromText } from '../src/services/cropContextService.js';
import { createInMemoryCropProfileStore } from '../src/services/cropProfileService.js';
import { getOpenAIClient } from '../src/services/openaiClient.js';

const QUINTAL_KG = 45.359237;
const images = [{ buffer: Buffer.from('mock-image'), mimetype: 'image/png' }];

const baseProfile = () => ({
  cropType: 'Maíz',
  productPresentation: { name: 'Grano seco', description: 'Grano seco desgranado', source: 'assumed' },
  productionSystem: 'convencional de campo abierto',
  commercialUnit: { name: 'quintal', description: '100 libras', baseUnitsPerCommercialUnit: 45.36 },
  landUsed: { squareMeters: 7000, description: 'Parcela típica de pequeño productor.' },
  yieldReference: {
    baseUnit: 'kg',
    referenceAreaM2: 10000,
    period: 'cycle',
    harvestsIncluded: 1,
    minimum: 2000,
    expected: 2500,
    maximum: 2800,
    technicalUpperLimit: 3200,
    basis: 'marketable-product',
    transformationFactor: null,
    description: 'Grano seco comercializable.',
  },
  productionPeriod: { minimumDays: 10, maximumDays: 20, description: 'Cosecha y venta' },
  nonProductionPeriod: { minimumDays: 130, maximumDays: 180, description: 'Hasta la siguiente cosecha' },
  assumptions: ['Variedad criolla', 'Sin riego tecnificado'],
  riskFactors: ['Sequía'],
  riskPercentage: 35,
  confidence: 'medium',
});

const baseAudit = () => ({
  cropType: 'Maíz',
  presentationName: 'Grano seco',
  productionSystem: 'convencional',
  yieldReference: { ...baseProfile().yieldReference, expected: 2400, maximum: 2700, technicalUpperLimit: 3300 },
  productionPeriod: { minimumDays: 10, maximumDays: 20, description: 'Cosecha' },
  nonProductionPeriod: { minimumDays: 130, maximumDays: 180, description: 'Espera' },
  crossCheck: 'Densidad 50,000 plantas/ha × 50 g por mazorca.',
  limitations: ['Sin datos de campo'],
});

const baseVisual = () => ({
  matchesExpectedProductType: true,
  identifiedCrop: 'maíz',
  plantHealthPercentage: 80,
  landCleanlinessPercentage: 65,
  visualConfidence: 'medium',
  evidenceSufficient: true,
  visualObservations: ['Plantas verdes'],
});

const baseMarket = () => ({
  prices: { minimum: 150, average: 200, maximum: 260 },
  salesChannel: 'retail',
  priceDescription: 'Precio minorista estimado por quintal.',
  localMarketHealth: { score: 70, status: 'favorable', description: 'Demanda estable.' },
});

const magaReference = {
  source: 'MAGA',
  matchType: 'exact',
  requestedProduct: 'Maíz',
  matchedProduct: 'Maíz blanco seco',
  actor: 'Minorista',
  market: 'La Terminal',
  measure: 'Quintal',
  currency: 'GTQ',
  minimum: 180,
  average: 220,
  maximum: 300,
  sampleSize: 90,
  firstDate: '2025-01-01',
  lastDate: '2025-12-31',
  quality: 'high',
  wholesaleContextOnly: false,
};

/** Mock de OpenAI que responde según el nombre del esquema y registra cada solicitud. */
const setupAgents = (t, overrides = {}) => {
  const previousApiKey = config.openai.apiKey;
  config.openai.apiKey = 'crop-v3-test-key';
  t.after(() => { config.openai.apiKey = previousApiKey; });

  const responses = {
    crop_visual: baseVisual,
    crop_agronomic: baseProfile,
    crop_audit: baseAudit,
    crop_review: () => ({ profile: baseProfile(), resolution: { status: 'resolved', justification: 'Corregido' } }),
    crop_market: baseMarket,
    business_flow: () => ({ flow: 'crop', reason: 'Cultivo' }),
    ...overrides,
  };
  const calls = [];
  t.mock.method(getOpenAIClient().chat.completions, 'create', async (request) => {
    const name = request.response_format.json_schema.name;
    assert.doesNotMatch(
      JSON.stringify(request.response_format.json_schema.schema),
      /careDetails|minimumExpectedExpenses|estimatedCostPerHectare|expenseBreakdown/,
      `${name} no debe solicitar costos ni gastos`
    );
    calls.push({ name, request });
    const responder = responses[name] ?? responses.business_flow;
    const value = await responder(calls.filter((call) => call.name === name).length);
    if (value instanceof Error) throw value;
    return { choices: [{ message: { content: JSON.stringify(value) } }] };
  });
  const count = (name) => calls.filter((call) => call.name === name).length;
  return { calls, count, responses };
};

const run = (observations = '', options = {}) => analyzeCropImages(images, 'Maíz', observations, {
  engine: 'v3',
  marketReferenceLookup: async () => ({ reference: null, reason: 'no-product-match' }),
  ...options,
});

const financialFields = (details) => {
  const {
    plantHealthPercentage, landCleanlinessPercentage, matchesExpectedProductType, estimationMetadata,
    ...financial
  } = details;
  return financial;
};

test('visual output never changes the agronomic or financial scenario (CA-01/02/21)', async (t) => {
  let visual = baseVisual();
  const { calls, count } = setupAgents(t, { crop_visual: () => visual });
  const profileStore = createInMemoryCropProfileStore();

  const healthy = await run('Parcela de 0.7 hectáreas.', { profileStore });
  visual = {
    ...baseVisual(),
    matchesExpectedProductType: false,
    identifiedCrop: 'frijol',
    plantHealthPercentage: 5,
    landCleanlinessPercentage: 10,
    visualConfidence: 'low',
    evidenceSufficient: false,
  };
  const degraded = await run('Parcela de 0.7 hectáreas.', { profileStore });

  assert.deepEqual(financialFields(degraded), financialFields(healthy));
  assert.equal(degraded.plantHealthPercentage, 5);
  assert.equal(degraded.matchesExpectedProductType, false);
  assert.equal(degraded.cropType, 'Maíz');
  assert.ok(degraded.estimationMetadata.warnings.some((warning) => /no coinciden/.test(warning)));
  assert.ok(degraded.estimationMetadata.warnings.some((warning) => /puntuaciones visuales son prudentes/.test(warning)));
  assert.equal(count('crop_agronomic'), 1);

  for (const { name, request } of calls.filter((call) => call.name !== 'crop_visual')) {
    const serialized = JSON.stringify(request.messages);
    assert.doesNotMatch(serialized, /image_url|data:image/, `${name} no debe recibir imágenes`);
    assert.doesNotMatch(serialized, /plantHealth|landCleanliness|frijol/, `${name} no debe recibir datos visuales`);
  }
});

test('server converts area and units and calculates expected revenue (CA-04/23)', async (t) => {
  setupAgents(t);
  const details = await run('Parcela de 0.7 hectáreas.', { profileStore: createInMemoryCropProfileStore() });

  assert.deepEqual(details.landUsed.squareMeters, 7000);
  assert.equal(details.landUsed.source, 'provided');
  assert.deepEqual(details.mainSalesUnit, { name: 'quintal', description: '100 libras' });
  assert.equal(details.estimationMetadata.commercialUnit.conversionSource, 'server-standard');
  assert.equal(details.estimationMetadata.commercialUnit.baseUnitsPerCommercialUnit, QUINTAL_KG);

  const quintals = (kgPerHa) => (kgPerHa * 0.7) / QUINTAL_KG;
  assert.deepEqual(details.expectedProduction, {
    minimum: Math.round(quintals(2000) * 100) / 100,
    expected: 38.58,
    maximum: Math.round(quintals(2800) * 100) / 100,
  });
  assert.equal(details.yieldPerHectare.expected, Math.round((2500 / QUINTAL_KG) * 100) / 100);
  assert.equal(details.estimatedMinimumRevenue, Math.round(quintals(2000) * 150 * 100) / 100);
  assert.equal(details.estimatedExpectedRevenue, Math.round(quintals(2500) * 200 * 100) / 100);
  assert.equal(details.estimatedMaximumRevenue, Math.round(quintals(2800) * 260 * 100) / 100);

  assert.ok(!Object.hasOwn(details, 'careDetails'));
  assert.ok(!Object.hasOwn(details, 'minimumExpectedExpenses'));
  assert.ok(!Object.hasOwn(details.estimationMetadata, 'expenseBreakdown'));
  assert.ok(!Object.hasOwn(details.estimationMetadata.audit.metrics, 'costDifferencePercent'));
  assert.deepEqual(
    [details.harvestCycle.minimumDays, details.harvestCycle.maximumDays],
    [140, 200]
  );
  assert.equal(details.estimationMetadata.consistencyStatus, 'consistent');
  assert.equal(details.estimationMetadata.verificationStatus, 'unverified');
  assert.equal(details.estimationMetadata.priceChannel, 'retail');
});

test('missing area uses the hypothetical reference surface (CA-05)', async (t) => {
  setupAgents(t);
  const details = await run('', { profileStore: createInMemoryCropProfileStore() });
  assert.equal(details.landUsed.source, 'assumed');
  assert.equal(details.landUsed.squareMeters, 7000);
  assert.match(details.landUsed.description, /hipotética/);
  assert.equal(details.estimationMetadata.isHypothetical, true);
});

test('raw harvest is transformed once and marketable product is never transformed (CA-08)', async (t) => {
  const rawProfile = () => ({
    ...baseProfile(),
    yieldReference: {
      ...baseProfile().yieldReference,
      basis: 'raw-harvest',
      transformationFactor: 0.8,
      minimum: 2500,
      expected: 3125,
      maximum: 3500,
      technicalUpperLimit: 4000,
    },
  });
  setupAgents(t, { crop_agronomic: rawProfile });
  const details = await run('1 hectárea', { profileStore: createInMemoryCropProfileStore() });
  assert.equal(details.estimationMetadata.yieldReference.expected, 2500);
  assert.equal(details.expectedProduction.expected, Math.round((2500 / QUINTAL_KG) * 100) / 100);
});

test('profiles are reused, deduplicated and keyed only by material assumptions (CA-09/10/11)', async (t) => {
  const { count } = setupAgents(t);
  const profileStore = createInMemoryCropProfileStore();

  const [first, second] = await Promise.all([
    run('0.5 ha', { profileStore }),
    run('2 ha', { profileStore }),
  ]);
  assert.equal(count('crop_agronomic'), 1);
  assert.equal(count('crop_audit'), 1);
  assert.equal(first.estimationMetadata.profileId, second.estimationMetadata.profileId);
  assert.deepEqual([first.landUsed.squareMeters, second.landUsed.squareMeters], [5000, 20000]);

  const reused = await run('1 ha', { profileStore });
  assert.equal(reused.estimationMetadata.profileReused, true);
  assert.equal(reused.estimationMetadata.profileVersion, 1);
  assert.equal(count('crop_agronomic'), 1);

  const greenhouse = await run('Cultivo en invernadero con riego por goteo', { profileStore });
  assert.notEqual(greenhouse.estimationMetadata.profileId, first.estimationMetadata.profileId);
  assert.equal(count('crop_agronomic'), 2);
});

test('discrepancies trigger one review; only resolved consensus is stored (CA-12/13/14)', async (t) => {
  const divergentAudit = () => ({
    ...baseAudit(),
    yieldReference: { ...baseAudit().yieldReference, expected: 1500, minimum: 1200, maximum: 1700 },
  });
  const corrected = () => ({
    profile: {
      ...baseProfile(),
      yieldReference: { ...baseProfile().yieldReference, minimum: 1300, expected: 1600, maximum: 1800 },
    },
    resolution: { status: 'resolved', justification: 'Se corrigió la densidad de siembra.' },
  });
  let review = corrected;
  const { count } = setupAgents(t, { crop_audit: divergentAudit, crop_review: () => review() });

  const store = createInMemoryCropProfileStore();
  const resolved = await run('1 ha', { profileStore: store });
  assert.equal(count('crop_review'), 1);
  assert.equal(resolved.estimationMetadata.consistencyStatus, 'consistent');
  assert.equal(resolved.estimationMetadata.audit.reviewed, true);
  assert.equal(resolved.estimationMetadata.yieldReference.expected, 1600);

  review = () => ({ profile: baseProfile(), resolution: { status: 'unresolved', justification: 'Sin acuerdo' } });
  const provisionalStore = createInMemoryCropProfileStore();
  const provisional = await run('1 ha', { profileStore: provisionalStore });
  assert.equal(count('crop_review'), 2);
  assert.equal(provisional.estimationMetadata.consistencyStatus, 'provisional');
  assert.ok(provisional.estimationMetadata.audit.reasons.some((reason) => /expected-difference/.test(reason)));
  assert.ok(provisional.estimationMetadata.warnings.some((warning) => /provisional/i.test(warning)));

  await run('1 ha', { profileStore: provisionalStore });
  assert.equal(count('crop_agronomic'), 3, 'un perfil provisional no se reutiliza');
});

test('a structurally invalid profile is reviewed and failure without candidates is an error (CA-06/15/16)', async (t) => {
  const invalid = () => ({
    ...baseProfile(),
    yieldReference: { ...baseProfile().yieldReference, transformationFactor: 0.5 },
  });
  let review = () => ({ profile: invalid(), resolution: { status: 'resolved', justification: 'x' } });
  const { count } = setupAgents(t, { crop_agronomic: invalid, crop_review: () => review() });

  await assert.rejects(
    run('1 ha', { profileStore: createInMemoryCropProfileStore() }),
    /estimación agronómica internamente válida/
  );
  assert.equal(count('crop_review'), 1);

  review = () => ({ profile: baseProfile(), resolution: { status: 'resolved', justification: 'Sin factor' } });
  const fixed = await run('1 ha', { profileStore: createInMemoryCropProfileStore() });
  assert.equal(fixed.estimationMetadata.consistencyStatus, 'consistent');
});

test('audit failure returns a provisional estimate that is not stored (CA-17)', async (t) => {
  const { count } = setupAgents(t, { crop_audit: () => new Error('timeout') });
  const store = createInMemoryCropProfileStore();
  const details = await run('1 ha', { profileStore: store });
  assert.equal(details.estimationMetadata.consistencyStatus, 'provisional');
  assert.equal(count('crop_review'), 0);
  await run('1 ha', { profileStore: store });
  assert.equal(count('crop_agronomic'), 2);
});

test('MAGA applies by scenario regardless of visual mismatch and falls back with a reason (CA-18/19/20)', async (t) => {
  setupAgents(t, { crop_visual: () => ({ ...baseVisual(), matchesExpectedProductType: false }) });
  const profileStore = createInMemoryCropProfileStore();

  const maga = await run('1 ha', {
    profileStore,
    marketReferenceLookup: async () => ({ reference: magaReference, reason: 'matched' }),
  });
  assert.deepEqual(maga.recentProductionPrices, { minimum: 180, average: 220, maximum: 300 });
  assert.equal(maga.recentProductionPricesSource.type, 'maga-retail');
  assert.equal(maga.recentProductionPricesSource.salesChannel, 'retail');
  assert.match(maga.localMarketHealth.description, /MAGA/);

  const incompatible = await run('1 ha', {
    profileStore,
    marketReferenceLookup: async () => ({
      reference: { ...magaReference, matchedProduct: 'Harina de maíz' },
      reason: 'matched',
    }),
  });
  assert.equal(incompatible.recentProductionPricesSource.type, 'model-estimate');
  assert.equal(incompatible.recentProductionPricesSource.fallbackReason, 'incompatible-reference');
  assert.deepEqual(incompatible.recentProductionPrices, baseMarket().prices);

  const missing = await run('1 ha', { profileStore });
  assert.equal(missing.recentProductionPricesSource.fallbackReason, 'no-product-match');
});

test('commercial units: user weight units win, variable units need declared ratios', () => {
  const profile = baseProfile();
  const warnings = [];
  const arroba = resolveCommercialUnit(normalizeCropContext({ productType: 'Maíz', specialObservations: 'Vendo por arroba' }), profile, warnings);
  assert.equal(arroba.name, 'arroba');
  assert.equal(arroba.baseUnitsPerCommercialUnit, 25 * 0.45359237);

  const box = resolveCommercialUnit(normalizeCropContext({ productType: 'Tomate' }), {
    ...profile, commercialUnit: { name: 'caja', description: 'Caja de madera', baseUnitsPerCommercialUnit: 22 },
  }, warnings);
  assert.equal(box.conversionSource, 'model-declared');
  assert.match(box.description, /equivalencia supuesta/);

  const unknown = resolveCommercialUnit(normalizeCropContext({ productType: 'Tomate' }), {
    ...profile, commercialUnit: { name: 'caja', description: 'Caja de madera', baseUnitsPerCommercialUnit: null },
  }, warnings);
  assert.equal(unknown.name, 'kilogramo');
  assert.ok(warnings.some((warning) => /no tiene un contenido conocido/.test(warning)));
});

test('area parsing converts known units and never guesses cuerdas', () => {
  assert.equal(parseAreaFromText('2 manzanas').area.squareMeters, Math.round(2 * 10000 * 0.835905 ** 2 * 100) / 100);
  assert.equal(parseAreaFromText('3 cuerdas de 25 x 25 varas').area.source, 'inferred');
  const cuerdas = parseAreaFromText('Tengo 3 cuerdas');
  assert.equal(cuerdas.area, null);
  assert.ok(cuerdas.warnings.length);
  assert.equal(parseAreaFromText('1 ha y 500 m2').area, null);
});

test('v2 engine flag routes to the legacy single prompt', async (t) => {
  const { count } = setupAgents(t, {
    crop_analysis: () => { throw new Error('legacy-called'); },
  });
  await assert.rejects(analyzeCropImages(images, 'Maíz', '', { engine: 'v2' }), /legacy-called/);
  assert.equal(count('crop_analysis'), 1);
  assert.equal(count('crop_agronomic'), 0);
});

test('v3 details serialize additive fields through HTTP', async (t) => {
  setupAgents(t);
  const previousApiKey = config.apiKey;
  const previousMongoUri = config.persistence.mongoUri;
  config.persistence.mongoUri = '';
  const previousEngine = config.crop.engine;
  config.apiKey = 'crop-v3-http-key';
  config.crop.engine = 'v3';
  t.after(() => {
    config.apiKey = previousApiKey;
    config.persistence.mongoUri = previousMongoUri;
    config.crop.engine = previousEngine;
  });

  const app = await buildApp({ logger: false });
  t.after(() => app.close());
  await app.ready();

  const payload = Buffer.from([
    '--crop-v3', 'Content-Disposition: form-data; name="productType"', '', 'Maíz v3 http',
    '--crop-v3', 'Content-Disposition: form-data; name="specialObservations"', '', '1 ha',
    '--crop-v3', 'Content-Disposition: form-data; name="images"; filename="crop.png"', 'Content-Type: image/png', '', 'mock',
    '--crop-v3--', '',
  ].join('\r\n'));
  const response = await app.inject({
    method: 'POST',
    url: '/analyze',
    headers: { 'x-api-key': config.apiKey, 'content-type': 'multipart/form-data; boundary=crop-v3' },
    payload,
  });

  assert.equal(response.statusCode, 200);
  const { details } = response.json();
  assert.equal(details.estimationMetadata.engineVersion, '3.1.0');
  assert.equal(details.estimationMetadata.audit.reviewed, false);
  assert.equal(typeof details.yieldPerHectare.expected, 'number');
  assert.equal(typeof details.expectedProduction.expected, 'number');
  assert.ok(!Object.hasOwn(details, 'careDetails'));
  assert.ok(!Object.hasOwn(details, 'minimumExpectedExpenses'));
  assert.ok(!Object.hasOwn(details.estimationMetadata, 'expenseBreakdown'));
  assert.ok(!Object.hasOwn(details.estimationMetadata.audit.metrics, 'costDifferencePercent'));
  assert.ok(['retail', 'wholesale', 'farmgate'].includes(details.recentProductionPricesSource.salesChannel));
  assert.equal(details.plantHealthPercentage, 80);
});
