import { config } from '../config.js';
import { createStructuredCompletion } from './openaiClient.js';

export const VISUAL_PROMPT_VERSION = '3.0.0';

export const VISUAL_SYSTEM_PROMPT = `Versión del prompt visual: ${VISUAL_PROMPT_VERSION}.

Eres un agente de evaluación visual de cultivos agrícolas.
Tu tarea exclusiva es verificar si las imágenes tienen relación con el cultivo
esperado y evaluar la salud visible de las plantas y la limpieza visible del terreno.

1. Evalúa únicamente evidencia visible, sin extrapolar al terreno completo.
2. No calcules superficie, rendimiento, producción, gastos, precios, ingresos,
   períodos de cosecha ni riesgo financiero.
3. No diagnostiques enfermedades específicas sin evidencia suficiente.
4. Si la imagen es insuficiente, declara baja confianza y no inventes síntomas.
5. Si no coincide el cultivo, no atribuyas a este las condiciones de la fotografía.
6. Devuelve exclusivamente los campos del esquema JSON visual, en español.

Campos:
- matchesExpectedProductType: true si las imágenes muestran el cultivo esperado o uno claramente relacionado.
- identifiedCrop: cultivo que se observa, o "no identificable".
- plantHealthPercentage: entero 0-100 según color, vigor, plagas, marchitez o deficiencias visibles.
- landCleanlinessPercentage: entero 0-100 según maleza, basura y orden visibles dentro del encuadre.
- visualConfidence: "low", "medium" o "high".
- evidenceSufficient: false si las imágenes no permiten evaluar las puntuaciones; en ese caso usa una \
valoración prudente intermedia y explícala en visualObservations.
- visualObservations: observaciones breves de lo visible.`;

export const VISUAL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'matchesExpectedProductType',
    'identifiedCrop',
    'plantHealthPercentage',
    'landCleanlinessPercentage',
    'visualConfidence',
    'evidenceSufficient',
    'visualObservations',
  ],
  properties: {
    matchesExpectedProductType: { type: 'boolean' },
    identifiedCrop: { type: 'string' },
    plantHealthPercentage: { type: 'integer', minimum: 0, maximum: 100 },
    landCleanlinessPercentage: { type: 'integer', minimum: 0, maximum: 100 },
    visualConfidence: { type: 'string', enum: ['low', 'medium', 'high'] },
    evidenceSufficient: { type: 'boolean' },
    visualObservations: { type: 'array', items: { type: 'string' } },
  },
};

const toDataUrl = ({ buffer, mimetype }) => `data:${mimetype};base64,${buffer.toString('base64')}`;

const isPercentage = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 100;

/**
 * Inferencia multimodal aislada. Solo recibe el cultivo esperado y las imágenes;
 * su salida nunca se usa para cálculos financieros.
 */
export const analyzeCropVisual = async ({ expectedProductType, images }) => {
  const visual = await createStructuredCompletion({
    name: 'crop_visual',
    schema: VISUAL_SCHEMA,
    model: config.crop.visualModel,
    timeoutMs: config.crop.agentTimeoutMs,
    messages: [
      { role: 'system', content: VISUAL_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Cultivo esperado: "${expectedProductType}".\nEvalúa estas ${images.length} imagen(es).`,
          },
          ...images.map((image) => ({ type: 'image_url', image_url: { url: toDataUrl(image) } })),
        ],
      },
    ],
  });

  if (
    typeof visual.matchesExpectedProductType !== 'boolean' ||
    !isPercentage(visual.plantHealthPercentage) ||
    !isPercentage(visual.landCleanlinessPercentage) ||
    !['low', 'medium', 'high'].includes(visual.visualConfidence) ||
    typeof visual.evidenceSufficient !== 'boolean'
  ) {
    throw new Error('El agente visual devolvió una evaluación inválida.');
  }
  return visual;
};
