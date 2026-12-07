import assert from 'node:assert/strict';
import test from 'node:test';

import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { getOpenAIClient } from '../src/services/openaiClient.js';

const cropDetails = {
  mainSalesUnit: { name: 'quintal', description: '100 libras' },
  matchesExpectedProductType: true,
  cropType: 'Maiz',
  productPresentation: { name: 'Grano seco', description: 'Venta local' },
  recentProductionPrices: { minimum: 150, maximum: 260, average: 200 },
  productionPeriod: { minimumDays: 10, maximumDays: 20, description: 'Dos cortes durante la temporada' },
  landUsed: { squareMeters: 10000, source: 'provided', description: '1 hectarea indicada' },
  nonProductionPeriod: {
    minimumDays: 130,
    maximumDays: 180,
    description: 'Desde el cierre anterior hasta vender grano seco del nuevo ciclo',
  },
  yieldPerHectare: { minimum: 20, maximum: 35, description: 'Quintales por hectarea por ciclo saludable' },
  localMarketHealth: { score: 70, status: 'favorable', description: 'Demanda estable' },
  riskPercentage: 35,
  riskFactors: ['Sequia'],
  plantHealthPercentage: 80,
  landCleanlinessPercentage: 65,
};

const multipartBody = (observations, imageCount = 1) => Buffer.from([
  '--crop-test',
  'Content-Disposition: form-data; name="productType"',
  '',
  'Maiz',
  '--crop-test',
  'Content-Disposition: form-data; name="specialObservations"',
  '',
  observations,
  ...Array.from({ length: imageCount }, (_, index) => [
    '--crop-test',
    `Content-Disposition: form-data; name="images"; filename="crop-${index}.png"`,
    'Content-Type: image/png',
    '',
    'mock-image',
  ]).flat(),
  '--crop-test--',
  '',
].join('\r\n'));

test('crop response contract and HTTP serialization', async (t) => {
  const previousApiKey = config.apiKey;
  const previousMongoUri = config.persistence.mongoUri;
  config.persistence.mongoUri = '';
  const previousOpenAIKey = config.openai.apiKey;
  const previousEngine = config.crop.engine;
  config.apiKey = 'crop-test-key';
  config.openai.apiKey = 'crop-test-openai-key';
  // Esta suite cubre el motor legacy v2 (rollback con CROP_ANALYSIS_ENGINE=v2).
  config.crop.engine = 'v2';
  t.after(() => {
    config.apiKey = previousApiKey;
    config.persistence.mongoUri = previousMongoUri;
    config.openai.apiKey = previousOpenAIKey;
    config.crop.engine = previousEngine;
  });

  let modelDetails;
  let cropRequest;
  t.mock.method(getOpenAIClient().chat.completions, 'create', async (request) => {
    const isCrop = request.response_format.json_schema.name === 'crop_analysis';
    if (isCrop) cropRequest = request;
    return {
      choices: [{
        message: {
          content: JSON.stringify(isCrop ? modelDetails : { flow: 'crop', reason: 'Cultivo' }),
        },
      }],
    };
  });

  const app = await buildApp({ logger: false });
  t.after(() => app.close());
  await app.ready();

  const analyze = (observations) => app.inject({
    method: 'POST',
    url: '/analyze',
    headers: {
      'x-api-key': config.apiKey,
      'content-type': 'multipart/form-data; boundary=crop-test',
    },
    payload: multipartBody(observations),
  });

  for (const [source, squareMeters, observations] of [
    ['provided', 1000, 'Superficie sembrada indicada de 1000 m2.'],
    ['inferred', 1200, 'Parcela rectangular sembrada de 30 por 40 metros.'],
    ['assumed', 7000, ''],
  ]) {
    await t.test(`preserves ${source} land and the complete inter-cycle wait`, async () => {
      modelDetails = {
        ...cropDetails,
        landUsed: { squareMeters, source, description: `Superficie ${source}` },
      };
      const response = await analyze(observations);
      assert.equal(response.statusCode, 200);
      const body = response.json();
      assert.equal(body.businessFlow, 'crop');
      assert.deepEqual(body.details, {
        ...modelDetails,
        recentProductionPricesSource: body.details.recentProductionPricesSource,
        harvestCycle: {
          minimumDays: 140,
          maximumDays: 200,
          description: body.details.harvestCycle.description,
        },
        expectedProduction: {
          minimum: 20 * squareMeters / 10000,
          maximum: 35 * squareMeters / 10000,
        },
        estimatedMinimumRevenue: 3000 * squareMeters / 10000,
        estimatedExpectedRevenue: 5500 * squareMeters / 10000,
        estimatedMaximumRevenue: 9100 * squareMeters / 10000,
      });
      assert.equal(body.details.recentProductionPricesSource.type, 'model-estimate');
      assert.ok(cropRequest.messages[1].content[0].text.includes(observations));
    });
  }

  await t.test('both new fields are required by the strict model schema and documented', () => {
    const modelSchema = cropRequest.response_format.json_schema.schema;
    const [httpSchema, traditionalSchema] =
      app.swagger().paths['/analyze'].post.responses[200].content['application/json'].schema
        .properties.details.anyOf;
    for (const field of ['landUsed', 'nonProductionPeriod', 'productionPeriod', 'yieldPerHectare']) {
      assert.ok(modelSchema.required.includes(field));
      assert.equal(modelSchema.properties[field].additionalProperties, false);
      // El contrato HTTP es un superconjunto aditivo del esquema v2 del modelo.
      for (const [property, definition] of Object.entries(modelSchema.properties[field].properties)) {
        assert.deepEqual(httpSchema.properties[field].properties[property], definition);
      }
      assert.equal(traditionalSchema.properties[field], undefined);
    }
    assert.equal(modelSchema.properties.landUsed.properties.squareMeters.minimum, 0);
    assert.deepEqual(modelSchema.properties.landUsed.properties.source.enum, [
      'provided', 'inferred', 'assumed',
    ]);
    for (const field of ['minimumDays', 'maximumDays']) {
      assert.deepEqual(modelSchema.properties.nonProductionPeriod.properties[field], {
        type: 'integer', minimum: 0,
      });
    }
    const prompt = cropRequest.messages[0].content;
    assert.ok(prompt.includes('Usa exactamente esta superficie'));
    assert.ok(prompt.includes('no uses una extensión universal'));
    assert.ok(prompt.includes('No es el tiempo restante desde la etapa visible'));
    assert.ok(prompt.includes('ni mide recuperación'));
    assert.ok(prompt.includes('cosecha normal y saludable'));
    assert.ok(prompt.includes('cosecha excelente y saludable'));
    assert.ok(prompt.includes('No reduzcas este potencial saludable'));
    assert.ok(prompt.includes('Incluye todos los cortes'));
    assert.ok(prompt.includes('Versión del prompt agrícola: 2.2.0'));
    assert.ok(prompt.includes('REGLAS PRIORITARIAS DE CONFIABILIDAD Y COHERENCIA'));
    assert.ok(prompt.includes('no representa el terreno real ni un promedio comprobado'));
    assert.ok(prompt.includes('unidad completa de mainSalesUnit'));
    assert.ok(prompt.includes('Distingue síntomas visibles de causas posibles'));
    assert.ok(prompt.includes('0-20 "muy desfavorable"'));
    assert.ok(prompt.includes('etiqueta en las descripciones aplicables todo cálculo'));
    assert.ok(prompt.includes('si es mayorista, indícalo como precio mayorista de referencia'));
  });

  await t.test('duplicate views remain one provided surface across multiple images', async () => {
    modelDetails = {
      ...cropDetails,
      landUsed: {
        squareMeters: 1000,
        source: 'provided',
        description: 'Superficie indicada por el usuario: 1000 m².',
      },
    };
    const response = await app.inject({
      method: 'POST',
      url: '/analyze',
      headers: {
        'x-api-key': config.apiKey,
        'content-type': 'multipart/form-data; boundary=crop-test',
      },
      payload: multipartBody('Misma parcela en ambas imágenes.', 2),
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().details.landUsed.squareMeters, 1000);
    assert.equal(response.json().details.expectedProduction.minimum, 2);
    assert.ok(cropRequest.messages[1].content[0].text.includes('estas 2 imagen(es)'));
    assert.ok(cropRequest.messages[0].content.includes('No deduzcas el área total solo de una foto'));
  });

  await t.test('continuous production can have no waiting interval', async () => {
    modelDetails = {
      ...cropDetails,
      nonProductionPeriod: {
        minimumDays: 0, maximumDays: 0, description: 'Ventas continuas sin interrupcion',
      },
    };
    const response = await analyze('Produccion continua.');
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().details.nonProductionPeriod, modelDetails.nonProductionPeriod);
    assert.equal(response.json().details.harvestCycle.minimumDays, 10);
    assert.equal(response.json().details.harvestCycle.maximumDays, 20);
  });

  await t.test('revenue fields are server-calculated and documented only in the HTTP contract', () => {
    const modelSchema = cropRequest.response_format.json_schema.schema;
    const httpSchema =
      app.swagger().paths['/analyze'].post.responses[200].content['application/json'].schema
        .properties.details.anyOf[0];
    for (const field of [
      'estimatedMinimumRevenue', 'estimatedExpectedRevenue', 'estimatedMaximumRevenue',
    ]) {
      assert.equal(modelSchema.properties[field], undefined);
      assert.equal(httpSchema.properties[field].type, 'number');
      assert.equal(httpSchema.properties[field].minimum, 0);
    }
    for (const field of ['harvestCycle', 'expectedProduction']) {
      assert.equal(modelSchema.properties[field], undefined);
      assert.equal(httpSchema.properties[field].type, 'object');
    }
    for (const field of ['careDetails', 'minimumExpectedExpenses']) {
      assert.equal(modelSchema.properties[field], undefined);
      assert.ok(!modelSchema.required.includes(field));
      assert.equal(httpSchema.properties[field], undefined);
    }
  });

  for (const [name, overrides, expected] of [
    ['fractional quantities and prices rounded to cents', {
      yieldPerHectare: { ...cropDetails.yieldPerHectare, minimum: 1.25, maximum: 2.75 },
      recentProductionPrices: { minimum: 3.33, average: 4.44, maximum: 5.55 },
    }, [4.16, 8.88, 15.26]],
    ['zero prices', {
      recentProductionPrices: { minimum: 0, average: 0, maximum: 0 },
    }, [0, 0, 0]],
    ['equal production and price bounds', {
      yieldPerHectare: { ...cropDetails.yieldPerHectare, minimum: 10, maximum: 10 },
      recentProductionPrices: { minimum: 200, average: 200, maximum: 200 },
    }, [2000, 2000, 2000]],
    ['area scaling without extra time or risk adjustment', {
      riskPercentage: 100,
      landUsed: { ...cropDetails.landUsed, squareMeters: 20000 },
      nonProductionPeriod: { ...cropDetails.nonProductionPeriod, maximumDays: 365 },
      estimatedMinimumRevenue: -1,
      estimatedExpectedRevenue: -1,
      estimatedMaximumRevenue: -1,
      plantHealthPercentage: 0,
      landCleanlinessPercentage: 0,
      expectedProduction: { minimum: 1, maximum: 1 },
      harvestCycle: { minimumDays: 1, maximumDays: 1 },
    }, [6000, 11000, 18200]],
  ]) {
    await t.test(`calculates cycle revenue for ${name}`, async () => {
      modelDetails = { ...cropDetails, ...overrides };
      const response = await analyze('');
      assert.equal(response.statusCode, 200);
      const details = response.json().details;
      assert.deepEqual([
        details.estimatedMinimumRevenue,
        details.estimatedExpectedRevenue,
        details.estimatedMaximumRevenue,
      ], expected);
    });
  }

  await t.test('unrelated crop returns a clearly hypothetical scenario', async () => {
    modelDetails = {
      ...cropDetails,
      matchesExpectedProductType: false,
      cropType: 'Maíz (escenario hipotético; no identificado en las imágenes)',
      productPresentation: {
        name: 'Grano seco',
        description: 'Escenario hipotético para el cultivo esperado; no describe las imágenes.',
      },
      landUsed: {
        squareMeters: 500,
        source: 'assumed',
        description: 'Superficie hipotética de referencia; no representa el terreno real ni un promedio comprobado.',
      },
    };
    const response = await analyze('');
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().status, true);
    assert.equal(response.json().details.matchesExpectedProductType, false);
    assert.match(response.json().details.cropType, /hipotético/);
    assert.match(response.json().details.productPresentation.description, /no describe las imágenes/);
  });

  for (const [name, productionPeriod, nonProductionPeriod, expectedCycle] of [
    ['single-day harvest', [1, 1], [110, 150], [111, 151]],
    ['seasonal harvest with several cuts', [30, 60], [270, 305], [300, 365]],
    ['continuous annual production', [365, 365], [0, 0], [365, 365]],
  ]) {
    await t.test(`adds active and inactive windows for ${name}`, async () => {
      modelDetails = {
        ...cropDetails,
        productionPeriod: {
          minimumDays: productionPeriod[0], maximumDays: productionPeriod[1], description: name,
        },
        nonProductionPeriod: {
          minimumDays: nonProductionPeriod[0], maximumDays: nonProductionPeriod[1], description: name,
        },
      };
      const response = await analyze('');
      assert.equal(response.statusCode, 200);
      const details = response.json().details;
      assert.deepEqual([
        details.harvestCycle.minimumDays, details.harvestCycle.maximumDays,
      ], expectedCycle);
      assert.deepEqual(details.expectedProduction, { minimum: 20, maximum: 35 });
    });
  }

  for (const [name, invalidDetails] of [
    ['zero area', { landUsed: { ...cropDetails.landUsed, squareMeters: 0 } }],
    ['negative area', { landUsed: { ...cropDetails.landUsed, squareMeters: -1 } }],
    ['missing area', { landUsed: undefined }],
    ['invalid land source', {
      landUsed: { ...cropDetails.landUsed, source: 'visual' },
    }],
    ['missing interval', { nonProductionPeriod: undefined }],
    ['reversed interval', {
      nonProductionPeriod: { ...cropDetails.nonProductionPeriod, minimumDays: 180, maximumDays: 130 },
    }],
    ['negative interval', {
      nonProductionPeriod: { ...cropDetails.nonProductionPeriod, minimumDays: -1 },
    }],
    ['fractional days', {
      nonProductionPeriod: { ...cropDetails.nonProductionPeriod, minimumDays: 1.5 },
    }],
    ['missing yield', { yieldPerHectare: undefined }],
    ['missing active window', { productionPeriod: undefined }],
    ['zero active window', {
      productionPeriod: { ...cropDetails.productionPeriod, minimumDays: 0 },
    }],
    ['fractional active window', {
      productionPeriod: { ...cropDetails.productionPeriod, minimumDays: 1.5 },
    }],
    ['reversed active window', {
      productionPeriod: { ...cropDetails.productionPeriod, minimumDays: 30, maximumDays: 20 },
    }],
    ['overflowing cycle', {
      productionPeriod: {
        ...cropDetails.productionPeriod,
        minimumDays: Number.MAX_SAFE_INTEGER,
        maximumDays: Number.MAX_SAFE_INTEGER,
      },
    }],
    ['missing prices', { recentProductionPrices: undefined }],
    ['zero healthy yield', { yieldPerHectare: { minimum: 0, maximum: 35 } }],
    ['negative yield', { yieldPerHectare: { minimum: -1, maximum: 35 } }],
    ['reversed yield', { yieldPerHectare: { minimum: 35, maximum: 20 } }],
    ['nonnumeric yield', { yieldPerHectare: { minimum: '20', maximum: 35 } }],
    ['negative price', { recentProductionPrices: { minimum: -1, average: 200, maximum: 260 } }],
    ['average below minimum price', {
      recentProductionPrices: { minimum: 150, average: 100, maximum: 260 },
    }],
    ['average above maximum price', {
      recentProductionPrices: { minimum: 150, average: 300, maximum: 260 },
    }],
    ['nonnumeric average price', {
      recentProductionPrices: { minimum: 150, average: null, maximum: 260 },
    }],
    ['market status inconsistent with score', {
      localMarketHealth: { score: 90, status: 'favorable', description: 'Demanda estable' },
    }],
    ['out-of-range visual health score', { plantHealthPercentage: 101 }],
    ['overflowing revenue', {
      yieldPerHectare: { minimum: 1e305, maximum: 1e305 },
    }],
    ['overflowing production', {
      yieldPerHectare: { minimum: 1e308, maximum: 1e308 },
      landUsed: { ...cropDetails.landUsed, squareMeters: 1e308 },
    }],
  ]) {
    await t.test(`rejects ${name} instead of returning a successful analysis`, async () => {
      modelDetails = { ...cropDetails, ...invalidDetails };
      const response = await analyze('');
      assert.equal(response.statusCode, 502);
      assert.equal(response.json().status, false);
    });
  }
});
