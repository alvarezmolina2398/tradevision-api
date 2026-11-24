import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { config } from '../src/config.js';
import { analyzeCropImages } from '../src/services/cropAnalysisService.js';
import {
  buildMagaIndex,
} from '../src/services/magaPriceIndexBuilder.js';
import {
  closeMagaPriceIndex,
  getMagaMarketReference,
} from '../src/services/magaPricesService.js';
import {
  areMagaUnitsCompatible,
  isValidMagaDate,
  normalizeMagaText,
  parseMagaPrice,
  parseMagaUnitKg,
} from '../src/services/magaPriceUtils.js';
import { getOpenAIClient } from '../src/services/openaiClient.js';

const cropDetails = {
  mainSalesUnit: { name: 'Quintal', description: '100 libras' },
  matchesExpectedProductType: true,
  cropType: 'Tomate',
  productPresentation: {
    name: 'Tomate de cocina, grande, de primera',
    description: 'Presentación solicitada.',
  },
  recentProductionPrices: { minimum: 100, average: 150, maximum: 200 },
  productionPeriod: { minimumDays: 10, maximumDays: 20, description: 'Una temporada.' },
  landUsed: { squareMeters: 1000, source: 'provided', description: 'Área indicada.' },
  nonProductionPeriod: { minimumDays: 30, maximumDays: 40, description: 'Entre ciclos.' },
  careDetails: [
    { activity: 'Limpia', description: 'Deshierbe.', frequency: '1 ciclo', estimatedCost: 50 },
  ],
  minimumExpectedExpenses: 50,
  yieldPerHectare: { minimum: 10, maximum: 20, description: 'Por ciclo.' },
  localMarketHealth: { score: 70, status: 'favorable', description: 'Mercado estable.' },
  riskPercentage: 30,
  riskFactors: ['Variación climática.'],
  plantHealthPercentage: 80,
  landCleanlinessPercentage: 70,
};

const makeRecord = (
  product,
  actor,
  market,
  measure,
  date,
  price,
  currency = 'GTQ'
) => ({
  Actor: actor,
  Periodicidad: 'Diario',
  Mercado: market,
  Producto: product,
  Medida: measure,
  Fecha: date,
  Moneda: currency,
  Precio: price,
});

const addSeries = (records, product, actor, market, measure, count, basePrice, start = '2025-01-01') => {
  const startDate = new Date(`${start}T00:00:00Z`);
  for (let index = 0; index < count; index += 1) {
    const date = new Date(startDate);
    date.setUTCDate(date.getUTCDate() + index);
    records.push(makeRecord(
      product,
      actor,
      market,
      measure,
      date.toISOString().slice(0, 10),
      (basePrice + index).toFixed(2)
    ));
  }
};

test('MAGA normalization, numeric parsing, dates and fixed-unit conversions', () => {
  assert.equal(normalizeMagaText('  Café   molido, de Primera '), 'cafe molido de primera');
  assert.equal(parseMagaPrice('150.25'), 150.25);
  assert.equal(parseMagaPrice('NaN'), null);
  assert.equal(parseMagaPrice(null), null);
  assert.equal(isValidMagaDate('2024-02-29'), true);
  assert.equal(isValidMagaDate('2023-02-29'), false);
  assert.equal(parseMagaUnitKg('Arroba (11.34 Kg)'), 11.34);
  assert.equal(parseMagaUnitKg('Caja (45 - 50 lb)'), null);
  assert.equal(parseMagaUnitKg('Quintal'), 45.359237);
  assert.equal(
    areMagaUnitsCompatible('Arroba (11.34 Kg)', {
      name: 'Quintal',
      description: '100 libras',
    }).compatible,
    true
  );
  assert.equal(
    areMagaUnitsCompatible('Caja (45 - 50 lb)', { name: 'Caja', description: 'Caja' }).compatible,
    true
  );
  assert.equal(
    areMagaUnitsCompatible('Caja (45 - 50 lb)', {
      name: 'Quintal',
      description: '100 libras',
    }).compatible,
    false
  );
});

test('streaming indexer filters, deduplicates and serves conservative references', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'maga-price-test-'));
  const sourcePath = path.join(directory, 'prices.json');
  const outputDirectory = path.join(directory, 'generated');
  const now = '2025-02-15';
  const records = [];

  addSeries(records, 'Tomate de cocina, grande, de primera', 'Minorista', 'La Terminal', 'Quintal', 35, 100);
  addSeries(records, 'Tomate de cocina, grande, de primera', 'Mayorista', 'La Terminal', 'Quintal', 35, 50);
  addSeries(records, 'Tomate de cocina, mediano, de primera', 'Minorista', 'La Terminal', 'Quintal', 35, 80);
  addSeries(records, 'Chile pimiento, grande, de primera', 'Minorista', 'CENMA', 'Quintal', 35, 40);
  addSeries(records, 'Tomate Manzano, mediano, de primera', 'Minorista', 'CENMA', 'Arroba (11.34 Kg)', 35, 10);
  addSeries(records, 'Papaya Tainung, mediana, de primera', 'Minorista', 'La Terminal', 'Caja (45 - 50 lb)', 35, 20);
  addSeries(records, 'Frijol rojo, de primera', 'Mayorista', 'La Terminal', 'Quintal', 35, 70);
  addSeries(records, 'Papa Loman, lavada, grande, de primera', 'Minorista', 'La Terminal', 'Quintal', 35, 60);
  addSeries(records, 'Papa Loman, lavada, grande, de primera', 'Minorista', 'CENMA', 'Quintal', 35, 65);
  addSeries(records, 'Filete de róbalo, de primera', 'Mayorista', 'La Terminal', 'Arroba (11.34 Kg)', 35, 90);
  addSeries(records, 'Producto con muestra pequeña', 'Minorista', 'CENMA', 'Quintal', 10, 10);
  addSeries(records, 'Producto sin fechas recientes', 'Minorista', 'CENMA', 'Quintal', 35, 10, '2020-01-01');
  addSeries(records, 'Cebolla blanca, de primera', 'Minorista', 'La Terminal', 'Quintal', 35, 100);
  addSeries(records, 'Cebolla blanca, de primera', 'Minorista', 'La Terminal', 'Quintal', 35, 600);

  records.push(
    makeRecord('Tomate de cocina, grande, de primera', 'Minorista', 'La Terminal', 'Quintal', '2025-01-01', '100.00'),
    makeRecord('Producto inválido', 'Minorista', 'CENMA', 'Quintal', '2025-01-01', null),
    makeRecord('Producto inválido', 'Minorista', 'CENMA', 'Quintal', '2025-01-02', '0'),
    makeRecord('Producto inválido', 'Minorista', 'CENMA', 'Quintal', '2025-01-03', '-1'),
    makeRecord('Producto inválido', 'Minorista', 'CENMA', 'Quintal', '2025-01-04', 'NaN'),
    makeRecord('Producto inválido', 'Minorista', 'CENMA', 'Quintal', '2025-01-05', '10', 'USD'),
    makeRecord('Producto inválido', 'Minorista', 'CENMA', 'Quintal', '2025-02-30', '10')
  );

  await writeFile(sourcePath, JSON.stringify(records), 'utf8');
  const build = await buildMagaIndex({ sourcePath, outputDirectory, batchSize: 20 });
  t.after(async () => {
    closeMagaPriceIndex();
    await rm(directory, { recursive: true, force: true });
  });

  assert.equal(build.processed, records.length);
  assert.equal(build.discarded.invalidPrice, 4);
  assert.equal(build.discarded.invalidCurrency, 1);
  assert.equal(build.discarded.invalidFields, 1);
  assert.equal(build.deduplicated, build.valid - 1);
  assert.ok(build.databaseBytes > 0);
  const pointer = JSON.parse(await readFile(path.join(outputDirectory, 'preciosmaga-index.json'), 'utf8'));

  const query = (product, observations = '') => getMagaMarketReference({
    product,
    observations,
    now,
    pointerPath: path.join(outputDirectory, 'preciosmaga-index.json'),
  });

  const exact = await query('Tomate de cocina, grande, de primera');
  assert.equal(exact.reason, 'matched');
  assert.equal(exact.reference.matchType, 'exact');
  assert.equal(exact.reference.actor, 'Minorista');
  assert.equal(exact.reference.minimum, 103.4);
  assert.equal(exact.reference.average, 117);
  assert.equal(exact.reference.maximum, 130.6);
  assert.equal(exact.reference.sampleSize, 35);
  assert.equal(exact.reference.lastDate, '2025-02-04');
  assert.equal(exact.reference.wholesaleContextOnly, false);

  const repeatedDates = await query('Cebolla blanca, de primera');
  assert.equal(repeatedDates.reference.minimum, 103.4);
  assert.equal(repeatedDates.reference.average, 117);
  assert.equal(repeatedDates.reference.maximum, 130.6);
  assert.equal(repeatedDates.reference.sampleSize, 35);

  const alias = await query('Chile dulce, grande, de primera');
  assert.equal(alias.reference.matchType, 'alias');
  assert.equal(alias.reference.matchedProduct, 'Chile pimiento, grande, de primera');

  const fuzzyAmbiguous = await query('Tomate de cocina');
  assert.equal(fuzzyAmbiguous.reason, 'matched');
  assert.equal(fuzzyAmbiguous.reference.matchType, 'lowest-price');
  assert.equal(fuzzyAmbiguous.reference.matchedProduct, 'Tomate de cocina, mediano, de primera');

  const genericName = await query('Tomate');
  assert.equal(genericName.reference.matchType, 'lowest-price');
  assert.equal(genericName.reference.matchedProduct, 'Tomate de cocina, mediano, de primera');
  assert.equal(genericName.reference.requestedProduct, 'Tomate');

  const fuzzyUnique = await query('Tomate Manzano');
  assert.equal(fuzzyUnique.reference.matchType, 'flexible');

  const incompatiblePresentation = await query(
    'Tomate de cocina, grande, de primera',
    'Presentación: harina.'
  );
  assert.equal(incompatiblePresentation.reason, 'incompatible-presentation');
  assert.equal(incompatiblePresentation.reference, null);

  const converted = await query('Tomate Manzano, mediano, de primera', 'Unidad: quintal.');
  assert.equal(converted.reference.measure, 'quintal');
  assert.ok(converted.reference.average > 100 && converted.reference.average < 120);

  const variableUnit = await query('Papaya Tainung, mediana, de primera', 'Unidad: quintal.');
  assert.equal(variableUnit.reason, 'incompatible-measure');

  const wholesale = await query('Frijol rojo, de primera');
  assert.equal(wholesale.reference.wholesaleContextOnly, true);
  assert.equal(wholesale.reference.actor, 'Mayorista');

  const lowestMarket = await query('Papa Loman, lavada, grande, de primera');
  assert.equal(lowestMarket.reference.market, 'La Terminal');
  assert.equal(lowestMarket.reference.matchType, 'exact');
  assert.equal((await query('Filete de róbalo, de primera')).reason, 'non-crop-product');
  assert.equal((await query('Producto con muestra pequeña')).reason, 'insufficient-sample');
  assert.equal((await query('Producto sin fechas recientes')).reason, 'stale-prices');
  assert.equal((await query('Producto inexistente')).reason, 'no-exact-or-alias-match');
  assert.equal(pointer.sourceHash, build.sourceHash);

  const rebuilt = await buildMagaIndex({ sourcePath, outputDirectory, batchSize: 20 });
  assert.notEqual(rebuilt.databaseFile, build.databaseFile);
  assert.equal(
    JSON.parse(await readFile(path.join(outputDirectory, 'preciosmaga-index.json'), 'utf8'))
      .databaseFile,
    rebuilt.databaseFile
  );

  await writeFile(sourcePath, `${JSON.stringify(records)} `, 'utf8');
  assert.equal((await query('Tomate de cocina, grande, de primera')).reason, 'source-changed');
});

test('missing and corrupt MAGA indices fall back without failing the analysis', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'maga-price-fallback-'));
  t.after(async () => {
    closeMagaPriceIndex();
    await rm(directory, { recursive: true, force: true });
  });
  const warnings = [];
  const logger = { warn: (details) => warnings.push(details.reason) };
  const missingPointer = path.join(directory, 'missing.json');

  assert.equal(
    (await getMagaMarketReference({ product: 'Tomate', pointerPath: missingPointer, logger })).reason,
    'index-not-built'
  );

  const corruptPointer = path.join(directory, 'corrupt.json');
  await writeFile(corruptPointer, '{invalid', 'utf8');
  assert.equal(
    (await getMagaMarketReference({ product: 'Tomate', pointerPath: corruptPointer, logger })).reason,
    'index-unavailable'
  );

  const missingDatabasePointer = path.join(directory, 'missing-database.json');
  await writeFile(missingDatabasePointer, JSON.stringify({
    schemaVersion: 1,
    databaseFile: 'missing.sqlite',
    sourceHash: 'expected',
  }), 'utf8');
  assert.equal(
    (await getMagaMarketReference({
      product: 'Tomate',
      pointerPath: missingDatabasePointer,
      logger,
    })).reason,
    'index-unavailable'
  );
  assert.deepEqual(warnings, ['index-not-built', 'index-unavailable']);
});

test('crop agent applies only compatible MAGA retail references and labels wholesale context', async (t) => {
  const previousApiKey = config.openai.apiKey;
  config.openai.apiKey = 'maga-test-openai-key';
  t.after(() => {
    config.openai.apiKey = previousApiKey;
  });

  let modelRequest;
  let responseDetails = cropDetails;
  t.mock.method(getOpenAIClient().chat.completions, 'create', async (request) => {
    modelRequest = request;
    return { choices: [{ message: { content: JSON.stringify(responseDetails) } }] };
  });

  const reference = {
    source: 'MAGA',
    matchType: 'exact',
    requestedProduct: 'Tomate',
    matchedProduct: 'Tomate',
    actor: 'Minorista',
    market: 'La Terminal',
    measure: 'Quintal',
    currency: 'GTQ',
    minimum: 90,
    average: 120,
    maximum: 160,
    sampleSize: 90,
    firstDate: '2025-01-01',
    lastDate: '2025-12-31',
    quality: 'high',
    wholesaleContextOnly: false,
  };
  const images = [{ buffer: Buffer.from('mock-image'), mimetype: 'image/png' }];

  const retailDetails = await analyzeCropImages(images, 'Tomate', '', {
    marketReferenceLookup: async () => ({ reference, reason: 'matched' }),
  });
  assert.deepEqual(retailDetails.recentProductionPrices, {
    minimum: 90,
    average: 120,
    maximum: 160,
  });
  assert.match(retailDetails.localMarketHealth.description, /referencia histórica minorista MAGA/);
  assert.equal(Object.hasOwn(retailDetails, 'marketReference'), false);
  assert.match(modelRequest.messages[1].content[0].text, /marketReference MAGA/);

  const convertedDetails = await analyzeCropImages(images, 'Tomate', '', {
    marketReferenceLookup: async () => ({
      reference: {
        ...reference,
        measure: 'Arroba (11.34 Kg)',
        minimum: 10,
        average: 20,
        maximum: 30,
      },
      reason: 'matched',
    }),
  });
  assert.deepEqual(convertedDetails.recentProductionPrices, {
    minimum: 40,
    average: 80,
    maximum: 120,
  });

  assert.equal(retailDetails.recentProductionPricesSource.type, 'maga-retail');
  assert.equal(retailDetails.recentProductionPricesSource.pricesAsOf, '2025-12-31');

  const wholesaleDetails = await analyzeCropImages(images, 'Tomate', '', {
    marketReferenceLookup: async () => ({
      reference: { ...reference, actor: 'Mayorista', wholesaleContextOnly: true },
      reason: 'matched',
    }),
  });
  assert.deepEqual(wholesaleDetails.recentProductionPrices, {
    minimum: 90,
    average: 120,
    maximum: 160,
  });
  assert.equal(wholesaleDetails.recentProductionPricesSource.type, 'maga-wholesale');
  assert.equal(wholesaleDetails.recentProductionPricesSource.pricesAsOf, '2025-12-31');
  assert.equal(wholesaleDetails.recentProductionPricesSource.periodStart, '2025-01-01');
  assert.match(wholesaleDetails.recentProductionPricesSource.analyzedAt, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(wholesaleDetails.localMarketHealth.description, /ni un precio minorista/);
  assert.match(modelRequest.messages[1].content[0].text, /se usará como precio de referencia/);

  const noReferenceDetails = await analyzeCropImages(images, 'Tomate', '', {
    marketReferenceLookup: async () => ({ reference: null, reason: 'no-product-match' }),
  });
  assert.deepEqual(noReferenceDetails.recentProductionPrices, cropDetails.recentProductionPrices);
  assert.equal(noReferenceDetails.recentProductionPricesSource.type, 'model-estimate');
  assert.equal(noReferenceDetails.recentProductionPricesSource.pricesAsOf, undefined);

  responseDetails = { ...cropDetails, matchesExpectedProductType: false };
  const mismatchDetails = await analyzeCropImages(images, 'Tomate', '', {
    marketReferenceLookup: async () => ({ reference, reason: 'matched' }),
  });
  assert.deepEqual(mismatchDetails.recentProductionPrices, cropDetails.recentProductionPrices);
  assert.equal(mismatchDetails.recentProductionPricesSource.type, 'model-estimate');
  assert.doesNotMatch(mismatchDetails.localMarketHealth.description, /MAGA/);
});
