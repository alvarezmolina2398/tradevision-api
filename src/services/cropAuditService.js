import { config } from '../config.js';
import {
  AGRONOMIC_SCHEMA,
  AGRONOMIC_SYSTEM_PROMPT,
  NON_PRODUCTION_PERIOD_SCHEMA,
  PRODUCTION_PERIOD_SCHEMA,
  YIELD_REFERENCE_SCHEMA,
} from './cropAgronomicService.js';
import { formatCropContextForModel } from './cropContextService.js';
import { createStructuredCompletion } from './openaiClient.js';

export const AUDIT_PROMPT_VERSION = '3.1.0';

export const AUDIT_SYSTEM_PROMPT = `Versión del prompt de auditoría: ${AUDIT_PROMPT_VERSION}.

Eres un auditor agronómico independiente para pequeños productores de Guatemala.
Genera una referencia propia, conservadora y habitual para el escenario textual
recibido. No tienes acceso a fotografías ni estadísticas externas verificadas.

- Estima por separado mínimo, esperado, máximo habitual y límite técnico.
- Comprueba que área, unidad, presentación y período sean inequívocos.
- Verifica si el escenario corresponde a manejo convencional, salvo que el usuario
  haya indicado otras condiciones. No introduzcas tecnología no sustentada.
- Comprueba que los cortes y ciclos no estén duplicados.
- Contrasta magnitudes usando una segunda aproximación agronómica cuando sea
  razonable (por ejemplo densidad de plantas × rendimiento por planta), sin
  inventar precisión ni forzar ese método en cultivos donde no sea adecuado.
- No estimes costos de producción ni gastos.
- Reporta limitaciones, supuestos e incertidumbre; no certifiques la exactitud.
- Devuelve exclusivamente el esquema JSON de auditoría.

Contrato: yieldReference usa baseUnit "kg" cuando el producto se vende por peso,
referenceAreaM2 = 10000, period = "cycle" y producto comercializable
(basis "marketable-product", transformationFactor null).
crossCheck resume la segunda aproximación usada o por qué no aplica.`;

export const AUDIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'cropType', 'presentationName', 'productionSystem', 'yieldReference', 'productionPeriod',
    'nonProductionPeriod', 'crossCheck', 'limitations',
  ],
  properties: {
    cropType: { type: 'string' },
    presentationName: { type: 'string' },
    productionSystem: { type: 'string' },
    yieldReference: YIELD_REFERENCE_SCHEMA,
    productionPeriod: PRODUCTION_PERIOD_SCHEMA,
    nonProductionPeriod: NON_PRODUCTION_PERIOD_SCHEMA,
    crossCheck: { type: 'string' },
    limitations: { type: 'array', items: { type: 'string' } },
  },
};

export const REVIEW_SYSTEM_PROMPT = `${AGRONOMIC_SYSTEM_PROMPT}

REVISIÓN DIRIGIDA
Recibirás tu estimación previa, una referencia independiente de auditoría y las
discrepancias concretas detectadas por el servidor. Revisa supuestos, unidades,
períodos, cortes y límites. Devuelve un perfil corregido y justificado; no selecciones
simplemente el valor más alto o más bajo ni promedies resultados incompatibles.
resolution.status = "resolved" solo si las discrepancias quedan explicadas o corregidas;
si no, "unresolved". La auditoría puede contener errores: no la copies sin justificación.`;

export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['profile', 'resolution'],
  properties: {
    profile: AGRONOMIC_SCHEMA,
    resolution: {
      type: 'object',
      additionalProperties: false,
      required: ['status', 'justification'],
      properties: {
        status: { type: 'string', enum: ['resolved', 'unresolved'] },
        justification: { type: 'string' },
      },
    },
  },
};

/** Referencia independiente: recibe el mismo contexto textual, sin la primera estimación. */
export const auditAgronomicScenario = (context) => createStructuredCompletion({
  name: 'crop_audit',
  schema: AUDIT_SCHEMA,
  model: config.crop.textModel,
  timeoutMs: config.crop.agentTimeoutMs,
  messages: [
    { role: 'system', content: AUDIT_SYSTEM_PROMPT },
    { role: 'user', content: formatCropContextForModel(context) },
  ],
});

/** Revisión acotada (un intento) con ambas estimaciones y los motivos de discrepancia. */
export const reviewAgronomicProfile = ({ context, profile, audit, reasons }) => createStructuredCompletion({
  name: 'crop_review',
  schema: REVIEW_SCHEMA,
  model: config.crop.textModel,
  timeoutMs: config.crop.agentTimeoutMs,
  messages: [
    { role: 'system', content: REVIEW_SYSTEM_PROMPT },
    {
      role: 'user',
      content: [
        formatCropContextForModel(context),
        `Estimación previa: ${JSON.stringify(profile)}`,
        `Referencia de auditoría: ${JSON.stringify(audit)}`,
        `Discrepancias detectadas: ${reasons.join('; ')}`,
      ].join('\n\n'),
    },
  ],
});
