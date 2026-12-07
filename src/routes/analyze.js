import { timingSafeEqual } from 'node:crypto';

import { config } from '../config.js';
import { BUSINESS_FLOWS, classifyBusinessFlow } from '../services/businessFlowClassifier.js';
import { analyzeCropImages } from '../services/cropAnalysisService.js';
import { analyzeStoreImages } from '../services/storeAnalysisService.js';
import { createAnalysisPersistence } from '../services/analysisPersistenceService.js';

const persistenceContext = Symbol('analysisPersistence');

// Códigos de error que emite @fastify/multipart al superar los límites configurados.
const MULTIPART_LIMIT_ERROR_CODES = new Set([
  'FST_REQ_FILE_TOO_LARGE', // una imagen supera maxFileSizeBytes
  'FST_FILES_LIMIT', // se excede el número máximo de imágenes
]);

const validateApiKey = async (request, reply) => {
  const providedApiKey = request.headers['x-api-key'];

  if (!config.apiKey) {
    request.log.error('La variable de entorno API_KEY no está configurada.');
    return reply.code(500).send({
      error: 'InternalServerError',
      message: 'La autenticación de la API no está configurada.',
    });
  }

  if (
    typeof providedApiKey !== 'string' ||
    providedApiKey.length !== config.apiKey.length ||
    !timingSafeEqual(Buffer.from(providedApiKey), Buffer.from(config.apiKey))
  ) {
    return reply.code(401).send({
      error: 'Unauthorized',
      message: 'API key inválida o ausente.',
    });
  }
};

/**
 * Recorre las partes recibidas en la petición multipart: valida y carga las
 * imágenes en memoria y captura los campos `productType` y `specialObservations`.
 *
 * @param {import('fastify').FastifyRequest} request
 * @returns {Promise<{ images: Array<{ filename: string, mimetype: string, buffer: Buffer }>, expectedProductType: string, specialObservations: string }>}
 * @throws {Error} con `statusCode` y `message` cuando una imagen no es válida o
 *   se superan los límites de subida.
 */
const collectMultipart = async (request) => {
  const context = request[persistenceContext];
  const images = context.request.images;
  let expectedProductType = '';
  let specialObservations = '';

  for await (const part of request.parts()) {
    if (part.type === 'field') {
      if (part.fieldname === 'productType' && typeof part.value === 'string') {
        expectedProductType = part.value.trim();
        context.request.productType = expectedProductType;
      }
      if (part.fieldname === 'specialObservations' && typeof part.value === 'string') {
        specialObservations = part.value.trim();
        context.request.specialObservations = specialObservations;
      }
      continue;
    }

    if (!config.upload.allowedMimeTypes.includes(part.mimetype)) {
      throw Object.assign(new Error(`Tipo de archivo no permitido: ${part.mimetype}`), {
        statusCode: 415,
        errorName: 'UnsupportedMediaType',
      });
    }

    images.push({
      filename: part.filename,
      mimetype: part.mimetype,
      buffer: await part.toBuffer(),
    });
  }

  return { images, expectedProductType, specialObservations };
};

const inventoryConsumptionScenarioSchema = {
  type: 'object',
  properties: {
    monthlyConsumptionPercentage: { type: 'number' },
    monthlyInventoryConsumedValue: { type: 'number' },
    coverageDays: { type: 'number' },
  },
};

const nullableNumber = { type: ['number', 'null'] };

const traditionalFinancialScenarioSchema = {
  type: 'object',
  properties: {
    revenue: { type: 'number' },
    revenueWithoutRestock: { type: 'number' },
    costOfGoodsSold: nullableNumber,
    additionalVariableExpenses: nullableNumber,
    fixedExpenses: nullableNumber,
    totalExpenses: nullableNumber,
    grossProfit: nullableNumber,
    contributionProfit: nullableNumber,
    operatingProfit: nullableNumber,
    impliedDailyTransactions: nullableNumber,
    weightedTurnoverPercent: nullableNumber,
    coverageDays: nullableNumber,
  },
};

// Detalle del flujo tradicional (businessFlow = "traditional").
const traditionalDetailsSchema = {
  type: 'object',
  properties: {
    matchesExpectedProductType: { type: 'boolean' },
    estimatedMinimumRevenue: { type: 'number' },
    estimatedExpectedRevenue: { type: 'number' },
    estimatedMaximumRevenue: { type: 'number' },
    estimatedAverageTicket: { type: 'number' },
    estimatedInventoryValue: { type: 'number' },
    estimatedInventoryCoverageDays: { type: 'number' },
    estimatedMonthlyInventoryConsumptionPercentage: { type: 'number' },
    inventoryConsumptionScenarios: {
      type: 'object',
      properties: {
        minimum: inventoryConsumptionScenarioSchema,
        expected: inventoryConsumptionScenarioSchema,
        maximum: inventoryConsumptionScenarioSchema,
      },
    },
    inventoryItems: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          quantity: { type: 'number' },
          unitPrice: { type: 'number' },
          subtotal: { type: 'number' },
        },
      },
    },
    estimatedWorkToolsValue: { type: 'number' },
    workTools: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          description: { type: 'string' },
          quantity: { type: 'number' },
          unitPrice: { type: 'number' },
          approximatePrice: { type: 'number' },
        },
      },
    },
    estimatedMonthlyExpenses: { type: 'number' },
    estimatedMonthlyProfit: { type: 'number' },
    productType: { type: 'string' },
    cleanlinessScore: { type: 'integer' },
    stockingScore: { type: 'integer' },
    organizationScore: { type: 'integer' },
    visibilityScore: { type: 'integer' },
    overallStoreScore: { type: 'integer' },
    // Bloques del motor v2 (TRADITIONAL_ANALYSIS_ENGINE=v2). En v2 los campos numéricos
    // anteriores valen 0 cuando la métrica no es estimable; ver analysisMetadata.metricStatus.
    visibleInventoryRange: {
      type: 'object',
      description: 'Rango monetario (GTQ) de la mercancía visible valorizada, por incertidumbre de conteo y precio (v2).',
      properties: {
        minimum: { type: 'number' },
        expected: { type: 'number' },
        maximum: { type: 'number' },
      },
    },
    financialScenarios: {
      type: ['object', 'null'],
      description: 'Ventas, costos y utilidad atribuibles a la mercancía visible por escenario; null si no es estimable (v2).',
      properties: {
        minimum: traditionalFinancialScenarioSchema,
        expected: traditionalFinancialScenarioSchema,
        maximum: traditionalFinancialScenarioSchema,
      },
    },
    analysisMetadata: {
      type: 'object',
      additionalProperties: true,
      description: 'Trazabilidad del motor v2: alcance, modo de proyección, evidencia, estado por métrica, auditoría, supuestos y advertencias.',
    },
  },
};

// Detalle del flujo de cultivos (businessFlow = "crop").
const cropDetailsSchema = {
  type: 'object',
  // `required` permite al serializador distinguir este esquema del tradicional.
  required: ['mainSalesUnit'],
  properties: {
    mainSalesUnit: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
      },
    },
    matchesExpectedProductType: { type: 'boolean' },
    cropType: { type: 'string' },
    productPresentation: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
      },
    },
    recentProductionPrices: {
      type: 'object',
      properties: {
        minimum: { type: 'number' },
        maximum: { type: 'number' },
        average: { type: 'number' },
      },
    },
    recentProductionPricesSource: {
      type: 'object',
      description: 'Origen de recentProductionPrices: MAGA minorista/mayorista (con fechas) o estimación del modelo.',
      properties: {
        type: { type: 'string', enum: ['maga-wholesale', 'maga-retail', 'model-estimate'] },
        source: { type: 'string' },
        actor: { type: 'string' },
        market: { type: 'string' },
        matchedProduct: { type: 'string' },
        measure: { type: 'string' },
        periodStart: { type: 'string' },
        pricesAsOf: { type: 'string', description: 'Fecha del precio MAGA más reciente usado.' },
        windowDays: { type: 'integer' },
        sampleSize: { type: 'integer' },
        quality: { type: 'string' },
        salesChannel: { type: 'string', enum: ['retail', 'wholesale', 'farmgate'], description: 'Canal al que corresponde el precio (v3).' },
        fallbackReason: { type: 'string', description: 'Motivo por el que no se usó MAGA cuando el precio es del modelo (v3).' },
        analyzedAt: { type: 'string', description: 'Fecha (YYYY-MM-DD) en que se calculó el análisis.' },
        description: { type: 'string' },
      },
    },
    harvestCycle: {
      type: 'object',
      description: 'Ciclo completo entre inicios de ventanas productivas: productionPeriod + nonProductionPeriod.',
      properties: {
        minimumDays: { type: 'integer' },
        maximumDays: { type: 'integer' },
        description: { type: 'string' },
      },
    },
    landUsed: {
      type: 'object',
      required: ['squareMeters', 'source', 'description'],
      properties: {
        squareMeters: { type: 'number', minimum: 0 },
        source: { type: 'string', enum: ['provided', 'inferred', 'assumed'] },
        description: { type: 'string' },
      },
    },
    productionPeriod: {
      type: 'object',
      required: ['minimumDays', 'maximumDays', 'description'],
      properties: {
        minimumDays: { type: 'integer', minimum: 1 },
        maximumDays: { type: 'integer', minimum: 1 },
        description: { type: 'string' },
      },
    },
    nonProductionPeriod: {
      type: 'object',
      required: ['minimumDays', 'maximumDays', 'description'],
      properties: {
        minimumDays: { type: 'integer', minimum: 0 },
        maximumDays: { type: 'integer', minimum: 0 },
        description: { type: 'string' },
      },
    },
    estimatedMinimumRevenue: {
      type: 'number',
      minimum: 0,
      description: 'Ingreso bruto mínimo por ciclo en GTQ: producción mínima por precio mínimo.',
    },
    estimatedExpectedRevenue: {
      type: 'number',
      minimum: 0,
      description: 'Ingreso bruto estimado por ciclo en GTQ. v3: producción esperada por precio promedio; v2: punto medio de producción por precio promedio.',
    },
    estimatedMaximumRevenue: {
      type: 'number',
      minimum: 0,
      description: 'Ingreso bruto máximo por ciclo en GTQ: producción máxima por precio máximo.',
    },
    expectedProduction: {
      type: 'object',
      description: 'Potencial saludable por ciclo: rendimiento por hectárea por superficie / 10000; mínimo normal, máximo excelente.',
      properties: {
        minimum: { type: 'number' },
        expected: { type: 'number', description: 'Producción esperada (v3).' },
        maximum: { type: 'number' },
      },
    },
    yieldPerHectare: {
      type: 'object',
      required: ['minimum', 'maximum', 'description'],
      properties: {
        minimum: { type: 'number', minimum: 0 },
        expected: { type: 'number', minimum: 0, description: 'Rendimiento esperado (v3).' },
        maximum: { type: 'number', minimum: 0 },
        description: { type: 'string' },
      },
    },
    localMarketHealth: {
      type: 'object',
      properties: {
        score: { type: 'integer' },
        status: { type: 'string' },
        description: { type: 'string' },
      },
    },
    riskPercentage: { type: 'integer' },
    riskFactors: { type: 'array', items: { type: 'string' } },
    plantHealthPercentage: { type: 'integer' },
    landCleanlinessPercentage: { type: 'integer' },
    estimationMetadata: {
      type: 'object',
      additionalProperties: true,
      description: 'Trazabilidad del motor v3: perfil, consenso, origen de superficie/unidad/precio, evidencia visual y advertencias.',
    },
  },
};

// Esquema de la ruta (documentación OpenAPI y validación de la respuesta).
const analyzeSchema = {
  tags: ['analyze'],
  summary: 'Analiza una o varias imágenes de un establecimiento o cultivo con IA',
  description:
    'Recibe imágenes de un negocio. Primero se clasifica el flujo según el motivo del negocio ' +
    'y las imágenes: "traditional" (comercios y microemprendimientos, métricas comerciales) o ' +
    '"crop" (cultivos, métricas productivas y de mercado). El campo `businessFlow` indica el ' +
    'flujo aplicado y la forma de `details`.',
  consumes: ['multipart/form-data'],
  response: {
    200: {
      type: 'object',
      properties: {
        status: { type: 'boolean' },
        message: { type: 'string' },
        businessFlow: { type: 'string', enum: Object.values(BUSINESS_FLOWS) },
        details: {
          anyOf: [
            cropDetailsSchema,
            traditionalDetailsSchema,
          ],
        },
      },
    },
  },
};

export const analyzeRoutes = async (app) => {
  const persistence = createAnalysisPersistence({ logger: app.log });
  app.addHook('onClose', async () => persistence.close());

  app.post(
    '/analyze',
    {
      schema: {
        ...analyzeSchema,
        security: [{ apiKey: [] }],
      },
      onRequest: async (request) => {
        request[persistenceContext] = {
          requestId: request.id,
          receivedAt: new Date(),
          request: { productType: '', specialObservations: '', images: [] },
        };
      },
      onSend: async (request, reply, payload) => {
        request[persistenceContext].payload = payload;
        return payload;
      },
      onResponse: async (request, reply) => {
        persistence.enqueue({
          ...request[persistenceContext],
          statusCode: reply.statusCode,
          completedAt: new Date(),
        });
      },
      preHandler: validateApiKey,
    },
    async (request, reply) => {
      if (!request.isMultipart()) {
        return reply.code(400).send({
          error: 'BadRequest',
          message: 'La petición debe ser multipart/form-data con imágenes.',
        });
      }

      let images;
      let expectedProductType;
      let specialObservations;

      try {
        ({ images, expectedProductType, specialObservations } = await collectMultipart(request));
      } catch (err) {
        request.log.error(err);

        if (MULTIPART_LIMIT_ERROR_CODES.has(err.code)) {
          return reply.code(413).send({
            error: 'PayloadTooLarge',
            message:
              'Alguna imagen supera el tamaño máximo permitido o se excedió el número de archivos.',
          });
        }

        if (err.statusCode) {
          return reply.code(err.statusCode).send({
            error: err.errorName ?? 'BadRequest',
            message: err.message,
          });
        }

        return reply.code(400).send({
          error: 'BadRequest',
          message: 'No se pudieron procesar las imágenes enviadas.',
        });
      }

      if (images.length === 0) {
        return reply.code(400).send({
          error: 'BadRequest',
          message: 'No se recibió ninguna imagen.',
        });
      }

      if (!expectedProductType) {
        return reply.code(400).send({
          error: 'BadRequest',
          message: 'Debe indicar el tipo de producto esperado en el campo "productType".',
        });
      }

      try {
        const { flow, reason } = await classifyBusinessFlow(
          images,
          expectedProductType,
          specialObservations
        );
        request.log.info({ businessFlow: flow, reason }, 'Flujo de análisis seleccionado');

        const details = flow === BUSINESS_FLOWS.CROP
          ? await analyzeCropImages(images, expectedProductType, specialObservations, {
            logger: request.log,
          })
          : await analyzeStoreImages(images, expectedProductType, specialObservations, {
            logger: request.log,
          });

        return reply.code(200).send({
          status: true,
          message: 'análisis completado exitosamente',
          businessFlow: flow,
          details,
        });
      } catch (err) {
        request.log.error(err);

        if (err.statusCode) {
          return reply.code(err.statusCode).send({
            status: false,
            message: err.message,
            ...(err.errorName ? { error: err.errorName } : {}),
          });
        }

        return reply.code(502).send({
          status: false,
          message: 'No se pudo completar el análisis de las imágenes.',
        });
      }
    }
  );
};
