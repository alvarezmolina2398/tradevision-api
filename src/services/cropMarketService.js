import { config } from '../config.js';
import { formatMagaReferenceForModel } from './magaPricesService.js';
import { createStructuredCompletion } from './openaiClient.js';

export const MARKET_PROMPT_VERSION = '3.0.0';

export const MARKET_SYSTEM_PROMPT = `Versión del prompt de mercado: ${MARKET_PROMPT_VERSION}.

Eres un agente de comercialización agrícola para pequeños productores rurales de Guatemala.
Trabajas solo con el contexto textual recibido; no tienes fotografías ni cotizaciones actuales.

- prices: precio en GTQ por UNA unidad comercial completa indicada, para la presentación indicada.
  Cumple minimum <= average <= maximum. average representa el precio típico (mediana), no un promedio
  de extremos. Si recibes marketReference MAGA compatible, usa exactamente sus valores; el servidor
  los aplicará de todos modos. Si es null, estima prudentemente con tu conocimiento y no afirmes haber
  consultado precios actuales ni presentes cifras como verificadas.
- salesChannel: canal al que corresponde el precio: "retail" (consumidor final), "wholesale"
  (mayorista) o "farmgate" (pagado al productor en finca). Usa el canal minorista local habitual si no
  hay otra indicación. No inventes descuentos universales al productor.
- priceDescription: unidad, presentación, canal y supuestos del precio, aclarando que es una estimación.
- localMarketHealth: demanda, estabilidad de precios, competencia, estacionalidad y facilidad de venta.
  score entero 0-100 y status según estos rangos: 0-20 "muy desfavorable", 21-40 "desfavorable",
  41-60 "estable", 61-80 "favorable", 81-100 "muy favorable". Si hay referencia MAGA, menciona fuente
  y fechas sin llamarla actual.
- Responde en español.`;

export const MARKET_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['prices', 'salesChannel', 'priceDescription', 'localMarketHealth'],
  properties: {
    prices: {
      type: 'object',
      additionalProperties: false,
      required: ['minimum', 'average', 'maximum'],
      properties: {
        minimum: { type: 'number', minimum: 0 },
        average: { type: 'number', minimum: 0 },
        maximum: { type: 'number', minimum: 0 },
      },
    },
    salesChannel: { type: 'string', enum: ['retail', 'wholesale', 'farmgate'] },
    priceDescription: { type: 'string' },
    localMarketHealth: {
      type: 'object',
      additionalProperties: false,
      required: ['score', 'status', 'description'],
      properties: {
        score: { type: 'integer', minimum: 0, maximum: 100 },
        status: {
          type: 'string',
          enum: ['muy favorable', 'favorable', 'estable', 'desfavorable', 'muy desfavorable'],
        },
        description: { type: 'string' },
      },
    },
  },
};

/** Estimación textual de mercado; recibe la unidad y presentación ya resueltas, nunca imágenes. */
export const estimateCropMarket = ({ cropType, presentation, unit, zone, marketReference }) =>
  createStructuredCompletion({
    name: 'crop_market',
    schema: MARKET_SCHEMA,
    model: config.crop.textModel,
    timeoutMs: config.crop.agentTimeoutMs,
    messages: [
      { role: 'system', content: MARKET_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          `Cultivo: "${cropType}".`,
          `Presentación: ${presentation.name}.`,
          `Unidad comercial: ${unit.name} (${unit.description}).`,
          `Zona: ${zone ?? 'no indicada'}.`,
          formatMagaReferenceForModel(marketReference),
        ].join('\n'),
      },
    ],
  });
