import { config } from '../config.js';
import { formatCropContextForModel } from './cropContextService.js';
import { createStructuredCompletion } from './openaiClient.js';

export const AGRONOMIC_PROMPT_VERSION = '3.1.0';
export const AGRONOMIC_SCHEMA_VERSION = 2;

export const AGRONOMIC_SYSTEM_PROMPT = `Versión del prompt agronómico: ${AGRONOMIC_PROMPT_VERSION}.

Eres un agente especializado en estimación agronómica
para pequeños productores rurales de Guatemala. Utiliza exclusivamente tu
conocimiento general y el contexto textual suministrado. No tienes acceso a
fotografías ni a fuentes externas verificadas.

REGLAS DE ESTIMACIÓN
1. Estima condiciones productivas saludables, habituales y conservadoras.
2. Si faltan datos, aplica el contexto predeterminado; no asumas alta tecnología,
   invernaderos, hidroponía, variedades de alto rendimiento o manejo intensivo.
3. Respeta las observaciones explícitas del usuario y distingue los supuestos.
4. Determina primero el rendimiento del producto comercializable por hectárea
   y ciclo, en kilogramos cuando corresponda. Para productos comercializados
   por unidades, usa una unidad base inequívoca y justifica su equivalencia.
5. Genera cuatro valores: mínimo conservador habitual, esperado representativo,
   máximo superior habitual y límite técnico excepcional del mismo escenario.
   Cumple 0 < minimum <= expected <= maximum <= technicalUpperLimit.
6. No utilices récords experimentales ni el máximo biológico de sistemas
   tecnificados como rendimiento normal de pequeños productores.
7. Mantén tecnología, variedad, presentación y período comparables entre los
   escenarios. No mezcles escenarios de campo abierto e invernadero.
8. Distingue rendimiento por planta, por área, por corte, por ciclo y por año.
   Incluye todos los cortes del período una sola vez. No dupliques rendimientos.
9. Para productos procesados, estima el producto vendible; si partes de materia
   prima, declara el factor de transformación y evita aplicarlo dos veces.
10. No ajustes el rendimiento para obtener márgenes positivos, ingresos elevados
    ni justificar la rentabilidad. No utilices precios para decidir producción.
11. Si hay superficie explícita, respétala. Si puede deducirse del texto con
    equivalencias confiables, declárala inferred. Si falta, genera una superficie
    hipotética de referencia para el cultivo y declárala assumed. No inventes
    equivalencias locales de cuerdas cuando no estén especificadas.
12. No estimes costos de producción ni gastos. Los ingresos los calcula el servidor.
13. productionPeriod y nonProductionPeriod deben cubrir un ciclo coherente,
    sin superposición. Para cultivos continuos usa una ventana explícita y para
    perennes no confundas establecimiento inicial con ciclos recurrentes.
14. Estima el riesgo contextual de forma heurística, no como probabilidad
    estadística validada. No utilices evidencia visual.
15. No afirmes haber consultado estadísticas o fuentes externas. Declara el
    origen model-knowledge y la incertidumbre de los supuestos.
16. Devuelve exclusivamente el esquema JSON agronómico, en español.

CONTRATO DE CAMPOS
- cropType: nombre normalizado del cultivo solicitado (no de una fotografía).
- productPresentation: presentación vendida; source "provided" si fue indicada, "assumed" si la eliges.
- productionSystem: sistema productivo del escenario (por ejemplo "convencional de campo abierto").
- commercialUnit: unidad comercial habitual para esa presentación en mercados rurales de Guatemala.
  baseUnitsPerCommercialUnit es cuántas unidades base (yieldReference.baseUnit) contiene una unidad
  comercial (por ejemplo 45.359237 kg por quintal de 100 libras). Usa null si la unidad no tiene un
  contenido conocido; no inventes el peso de cajas, costales, redes o manojos sin declararlo en description.
- landUsed: superficie hipotética de referencia para un pequeño productor de este cultivo en m²; el
  servidor usa la superficie del usuario cuando existe. Explica en description que es un supuesto.
- yieldReference: baseUnit ("kg" o una unidad de conteo inequívoca), referenceAreaM2 = 10000,
  period = "cycle", harvestsIncluded = número de cortes incluidos, basis = "marketable-product"
  (preferido) o "raw-harvest" con transformationFactor entre 0 y 1; si basis es "marketable-product",
  transformationFactor debe ser null.
- assumptions: supuestos materiales del escenario.
- riskFactors y riskPercentage (0-100): riesgos contextuales hipotéticos, sin evidencia visual.
- confidence: "low", "medium" o "high" según la incertidumbre del escenario.`;

const periodSchema = (minimum) => ({
  type: 'object',
  additionalProperties: false,
  required: ['minimumDays', 'maximumDays', 'description'],
  properties: {
    minimumDays: { type: 'integer', minimum },
    maximumDays: { type: 'integer', minimum },
    description: { type: 'string' },
  },
});

export const YIELD_REFERENCE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'baseUnit', 'referenceAreaM2', 'period', 'harvestsIncluded', 'minimum', 'expected',
    'maximum', 'technicalUpperLimit', 'basis', 'transformationFactor', 'description',
  ],
  properties: {
    baseUnit: { type: 'string' },
    referenceAreaM2: { type: 'number', minimum: 0 },
    period: { type: 'string', enum: ['cycle', 'year'] },
    harvestsIncluded: { type: 'integer', minimum: 1 },
    minimum: { type: 'number', minimum: 0 },
    expected: { type: 'number', minimum: 0 },
    maximum: { type: 'number', minimum: 0 },
    technicalUpperLimit: { type: 'number', minimum: 0 },
    basis: { type: 'string', enum: ['marketable-product', 'raw-harvest'] },
    transformationFactor: { type: ['number', 'null'] },
    description: { type: 'string' },
  },
};

export const PRODUCTION_PERIOD_SCHEMA = periodSchema(1);
export const NON_PRODUCTION_PERIOD_SCHEMA = periodSchema(0);

export const AGRONOMIC_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'cropType', 'productPresentation', 'productionSystem', 'commercialUnit', 'landUsed',
    'yieldReference', 'productionPeriod', 'nonProductionPeriod', 'assumptions',
    'riskFactors', 'riskPercentage', 'confidence',
  ],
  properties: {
    cropType: { type: 'string' },
    productPresentation: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'description', 'source'],
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        source: { type: 'string', enum: ['provided', 'assumed'] },
      },
    },
    productionSystem: { type: 'string' },
    commercialUnit: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'description', 'baseUnitsPerCommercialUnit'],
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        baseUnitsPerCommercialUnit: { type: ['number', 'null'] },
      },
    },
    landUsed: {
      type: 'object',
      additionalProperties: false,
      required: ['squareMeters', 'description'],
      properties: {
        squareMeters: { type: 'number', minimum: 0 },
        description: { type: 'string' },
      },
    },
    yieldReference: YIELD_REFERENCE_SCHEMA,
    productionPeriod: PRODUCTION_PERIOD_SCHEMA,
    nonProductionPeriod: NON_PRODUCTION_PERIOD_SCHEMA,
    assumptions: { type: 'array', items: { type: 'string' } },
    riskFactors: { type: 'array', items: { type: 'string' } },
    riskPercentage: { type: 'integer', minimum: 0, maximum: 100 },
    confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
  },
};

/** Estimación agronómica textual. Nunca recibe imágenes, resultados visuales ni precios. */
export const estimateAgronomicProfile = (context) => createStructuredCompletion({
  name: 'crop_agronomic',
  schema: AGRONOMIC_SCHEMA,
  model: config.crop.textModel,
  timeoutMs: config.crop.agentTimeoutMs,
  messages: [
    { role: 'system', content: AGRONOMIC_SYSTEM_PROMPT },
    { role: 'user', content: formatCropContextForModel(context) },
  ],
});
