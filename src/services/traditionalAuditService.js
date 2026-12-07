import { config } from '../config.js';
import { createStructuredCompletion } from './openaiClient.js';
import { AUDIT_SCHEMA, ISSUE_CODES, ISSUE_TARGET_TYPES } from './traditionalSchemas.js';

export const TRADITIONAL_AUDIT_PROMPT_VERSION = '2.1.0';

export const TRADITIONAL_AUDIT_SYSTEM_PROMPT = `Versión del prompt de auditoría tradicional: ${TRADITIONAL_AUDIT_PROMPT_VERSION}.

Actúa como auditor crítico de estimaciones de mercancía visible en micronegocios
de Guatemala. Revisa independientemente los parámetros y sus resultados.

- No añadas mercancía ni modifiques cantidades visuales, ni inventes ventas de servicios.
- Revisa que las unidades, presentaciones, precios minoristas y costos sean compatibles.
- Revisa si la rotación mensual de cada categoría es plausible para el giro, escala y
  contexto. Más de 100% requiere reposición hipotética explícita y defendible.
- Contrasta ingresos con ticket, demanda y días de operación del mismo alcance.
- Comprueba que los costos variables acompañen las ventas y no se dupliquen costos.
- Identifica márgenes, rotaciones o dispersiones extraordinarias y explica por qué
  requieren revisión. No obligues a obtener rentabilidad positiva.
- Distingue problemas matemáticos (a resolver por servidor) de problemas de plausibilidad.
- No uses fuentes externas, MAGA ni afirmes que conoces ventas reales.
- No apruebes una estimación solo porque su aritmética sea correcta.
- Si hay un problema, identifica el campo, la evidencia y una instrucción concreta
  de corrección. Si faltan datos, indica qué resultado debe quedar no estimable.
- Para cada issue usa targetType (price, cost, turnover, demand, expenses o general)
  y targetId: el groupId para price/cost, la categoría para turnover o null.
- En mercancía de compra frecuente la reposición dentro del mes es habitual; no la
  rechaces solo por superar 100% si el giro y la demanda la respaldan.
- Usa severity "high" solo cuando un dato invalida el resultado (unidad equivocada,
  precio o rotación imposibles), no por incertidumbre normal o falta de datos externos.
- decision: "approve" si es plausible dentro de una incertidumbre razonable, aunque
  tengas observaciones menores (repórtalas con severity low o medium); "revise" solo si
  un problema cambia materialmente los resultados; "insufficient_evidence" si no se
  puede proyectar ventas de forma defendible.
- Devuelve JSON con decision, issues y limitations; no reemplaces los totales calculados.`;

/** Auditoría independiente; no recibe imágenes ni instrucciones de aprobar. */
export const auditTraditionalEstimate = async ({ inventory, profile, result, context }) => {
  const audit = await createStructuredCompletion({
    name: 'traditional_audit',
    schema: AUDIT_SCHEMA,
    model: config.traditional.textModel,
    timeoutMs: config.traditional.agentTimeoutMs,
    messages: [
      { role: 'system', content: TRADITIONAL_AUDIT_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `Estimación a auditar (JSON):\n${JSON.stringify({
          requestedProductType: context.expectedProductType,
          observedProductType: context.observedProductType,
          businessModel: context.businessModel,
          projectionMode: context.projectionMode,
          inventory: inventory.map(({ id, name, category, presentation, saleUnit, quantity }) =>
            ({ groupId: id, name, category, presentation, saleUnit, quantity })),
          commercialProfile: profile,
          calculatedResults: result,
        })}`,
      },
    ],
  });

  if (
    !['approve', 'revise', 'insufficient_evidence'].includes(audit?.decision) ||
    !Array.isArray(audit.issues) ||
    !audit.issues.every((item) => ISSUE_CODES.includes(item.code) && ISSUE_TARGET_TYPES.includes(item.targetType))
  ) {
    throw new Error('El auditor devolvió una auditoría inválida.');
  }
  return {
    ...audit,
    issues: audit.issues.map((item) => ({ ...item, source: 'audit' })),
    limitations: Array.isArray(audit.limitations) ? audit.limitations : [],
  };
};
