import { config } from '../config.js';
import { auditTraditionalEstimate } from './traditionalAuditService.js';
import {
  estimateTraditionalCommercialProfile,
  reviseTraditionalCommercialProfile,
} from './traditionalCommercialService.js';
import {
  calculateTraditionalFinancials,
  findFinancialInvariantViolations,
} from './traditionalFinancialEngine.js';
import { deduplicateImages } from './traditionalImageDedup.js';
import { mapTraditionalResponse } from './traditionalResponseMapper.js';
import {
  crossCheckDemand,
  normalizeCategory,
  validateCommercialProfile,
  validateVisualExtraction,
} from './traditionalValidationService.js';
import { analyzeTraditionalVisual } from './traditionalVisualService.js';

const capAt100 = (range) => ({
  minimum: Math.min(range.minimum, 100),
  expected: Math.min(range.expected, 100),
  maximum: Math.min(range.maximum, 100),
});

const targets = (issue, targetType, id) =>
  issue.targetType === targetType &&
  (targetType === 'turnover' ? normalizeCategory(issue.targetId) === id : issue.targetId === id);

/**
 * Construye la entrada del motor financiero a partir del perfil validado y de las
 * decisiones de degradación. Solo usa grupos visibles con precio válido.
 */
const buildEngineInput = ({ inventory, normalized, excludedIds = new Set(), unknownCostIds = new Set(),
  revenueBlocked = false, capCategories = new Set(), expensesBlocked = false }) => {
  const valuedGroups = inventory
    .filter((group) => normalized.prices.get(group.id)?.status === 'valued' && !excludedIds.has(group.id))
    .map((group) => {
      const price = normalized.prices.get(group.id);
      return {
        ...group,
        unitPrice: price.unitPrice,
        unitCost: unknownCostIds.has(group.id) ? null : price.unitCost,
        priceSource: price.source,
      };
    });
  const categories = [...new Set(valuedGroups.map((group) => group.categoryKey))];
  const turnoverValid = categories.every((key) => normalized.turnover.get(key)?.status === 'valid');
  const turnover = revenueBlocked || !turnoverValid
    ? null
    : new Map(categories.map((key) => {
      const { range } = normalized.turnover.get(key);
      return [key, capCategories.has(key) ? capAt100(range) : range];
    }));

  return {
    valuedGroups,
    engineInput: {
      groups: valuedGroups.map((group) => ({
        id: group.id,
        category: group.categoryKey,
        quantity: group.quantity,
        unitPrice: group.unitPrice,
        unitCost: group.unitCost,
      })),
      turnover,
      demand: {
        operatingDays: normalized.demand.operatingDays,
        averageTicket: normalized.demand.averageTicket?.expected ?? null,
      },
      expenses: expensesBlocked
        ? { variableRate: null, fixedMonthly: null }
        : { variableRate: normalized.expenses.variableRate, fixedMonthly: normalized.expenses.fixedMonthly },
    },
  };
};

/** Valida un perfil, calcula resultados preliminares y contrasta la demanda. */
const evaluateProfile = ({ profile, inventory, workTools, projectionMode }) => {
  const { alerts } = config.traditional;
  const validation = validateCommercialProfile(profile, { inventory, workTools, projectionMode, alerts });
  const { engineInput } = buildEngineInput({ inventory, normalized: validation.normalized });
  const result = calculateTraditionalFinancials(engineInput);
  const demandCheck = crossCheckDemand(result.scenarios, validation.normalized.demand, alerts.demandDeviationRatio);
  return {
    profile,
    validation,
    result,
    demandCheck,
    serverIssues: [...validation.issues, ...demandCheck.issues],
  };
};

/**
 * Aplica la degradación segura después de la última auditoría: excluye grupos con
 * precio no defendible, elimina reposición no aprobada y bloquea las métricas que
 * no se pueden sostener. Nunca introduce cifras alternativas.
 */
const resolveFinal = ({ state, audit, auditStatus, inventory, projectionMode, validationPolicy, warnings }) => {
  const strict = validationPolicy === 'strict';
  const { normalized } = state.validation;
  const unresolvedAudit = audit && audit.decision !== 'approve' ? audit.issues : [];
  const highAudit = unresolvedAudit.filter((item) => item.severity === 'high');
  const finalWarnings = [...warnings, ...state.validation.warnings];
  const limitations = [...(audit?.limitations ?? []), ...(state.profile.limitations ?? [])];

  const excludedIds = new Set();
  const excludedGroups = [];
  const unknownCostIds = new Set();
  for (const group of inventory) {
    const price = normalized.prices.get(group.id);
    if (price?.status !== 'valued') {
      excludedIds.add(group.id);
      excludedGroups.push({ id: group.id, name: group.name, reason: price?.reason ?? 'price-unavailable' });
    } else if (highAudit.some((item) => targets(item, 'price', group.id))) {
      excludedIds.add(group.id);
      excludedGroups.push({ id: group.id, name: group.name, reason: 'audit-unresolved-price' });
    }
    if (highAudit.some((item) => targets(item, 'cost', group.id))) unknownCostIds.add(group.id);
  }
  if (excludedGroups.length) {
    finalWarnings.push(`Se excluyeron de la valoración ${excludedGroups.length} grupo(s) sin precio defendible.`);
  }

  let revenueBlocked = false;
  if (audit?.decision === 'insufficient_evidence') {
    revenueBlocked = true;
    limitations.push('El auditor consideró que no hay base suficiente para proyectar ventas.');
  }
  if (highAudit.some((item) => item.targetType === 'demand' ||
    (item.targetType === 'turnover' && item.code !== 'UNSUPPORTED_RESTOCK'))) {
    revenueBlocked = true;
    limitations.push('La rotación o la demanda no superaron la auditoría; la proyección de ventas no es estimable.');
  }
  const remainingInvalidTurnover = state.serverIssues.some((item) =>
    item.targetType === 'turnover' && item.severity === 'high' && item.code !== 'UNSUPPORTED_RESTOCK');
  if (remainingInvalidTurnover) finalWarnings.push('Persisten rotaciones inválidas; la proyección de ventas no es estimable.');

  const capCategories = new Set();
  for (const [key, entry] of normalized.turnover) {
    if (entry.status !== 'valid' || entry.range.maximum <= 100) continue;
    const restockUnsupported = strict
      // Estricta: exige aprobación explícita y demanda implícita coherente con la referencia.
      ? audit?.decision !== 'approve' || state.demandCheck.status !== 'consistent'
      // Balanceada: se rechaza ante evidencia en contra (demanda contradictoria o hallazgo grave). Sin auditoría
      // se exige al menos un contraste independiente: la demanda debe ser consistente. Con insufficient_evidence
      // la proyección completa ya queda bloqueada, así que no se evalúa aquí.
      : state.demandCheck.status === 'mismatch' ||
        (auditStatus === 'unavailable' && state.demandCheck.status !== 'consistent') ||
        highAudit.some((item) => item.targetType === 'demand' || targets(item, 'turnover', key));
    const restockRejected = projectionMode === 'single_stock' || !entry.restockAssumed || restockUnsupported ||
      unresolvedAudit.some((item) => item.code === 'UNSUPPORTED_RESTOCK' &&
        (targets(item, 'turnover', key) || item.targetType === 'general'));
    if (restockRejected) capCategories.add(key);
  }
  const restockRemoved = capCategories.size > 0;
  if (restockRemoved) {
    finalWarnings.push('La reposición hipotética no fue aprobada; las rotaciones se limitaron a la venta del stock visible (100 %).');
  }

  const expensesBlocked = highAudit.some((item) => item.targetType === 'expenses');
  if (expensesBlocked) limitations.push('Los gastos atribuibles no superaron la auditoría; la utilidad operativa no es estimable.');
  if (unknownCostIds.size) limitations.push('Hay costos de adquisición sin respaldo; la utilidad no es estimable.');

  const { valuedGroups, engineInput } = buildEngineInput({
    inventory, normalized, excludedIds, unknownCostIds, revenueBlocked, capCategories, expensesBlocked,
  });
  const financial = calculateTraditionalFinancials(engineInput);
  const violations = findFinancialInvariantViolations(financial);
  if (violations.length) {
    throw new Error(`El cálculo tradicional violó invariantes: ${violations.join(', ')}.`);
  }
  const demandCheck = crossCheckDemand(financial.scenarios, normalized.demand, config.traditional.alerts.demandDeviationRatio);
  if (demandCheck.status === 'mismatch') finalWarnings.push(demandCheck.issues[0].reason);
  if (financial.scenarios && demandCheck.status === 'unavailable') {
    limitations.push('No fue posible contrastar la rotación con ticket, días operativos y demanda.');
  }
  for (const item of unresolvedAudit.filter((entry) => entry.severity !== 'high')) {
    finalWarnings.push(`Auditoría: ${item.reason}`);
  }

  const degraded = excludedGroups.length > 0 || restockRemoved || revenueBlocked || expensesBlocked ||
    unknownCostIds.size > 0 || remainingInvalidTurnover;
  let confidence = 'medium';
  const lowConfidence = strict
    ? audit?.decision !== 'approve' || demandCheck.status !== 'consistent'
    : audit?.decision === 'insufficient_evidence' || highAudit.length > 0 || demandCheck.status === 'mismatch';
  if (auditStatus === 'unavailable' || lowConfidence || degraded) {
    confidence = 'low';
  } else if (audit?.decision !== 'approve' || demandCheck.status !== 'consistent') {
    confidence = 'medium';
  } else if (inventory.every((group) => !group.ambiguousOverlap) && state.serverIssues.length === 0) {
    confidence = 'high';
  }

  return {
    valuedGroups,
    excludedGroups,
    financial,
    toolPrices: normalized.toolPrices,
    demand: {
      averageTicket: normalized.demand.averageTicket?.expected ?? null,
      operatingDays: normalized.demand.operatingDays,
    },
    demandCheck: demandCheck.status,
    restockRemoved,
    validationPolicy: strict ? 'strict' : 'balanced',
    confidence,
    auditStatus,
    assumptions: state.profile.assumptions ?? [],
    limitations,
    warnings: finalWarnings,
  };
};

/**
 * Flujo tradicional v2: deduplicación exacta, extracción visual multivista,
 * perfil comercial sin imágenes, motor determinista y auditoría independiente.
 */
export const analyzeStoreImagesV2 = async (images, expectedProductType, specialObservations = '', {
  logger,
  projectionMode = config.traditional.projectionMode,
  validationPolicy = config.traditional.validationPolicy,
  maxRevisions = config.traditional.maxRevisions,
} = {}) => {
  const uniqueImages = deduplicateImages(images);
  const visual = await analyzeTraditionalVisual({ expectedProductType, images: uniqueImages });

  if (visual?.businessMatch === 'mismatch') {
    throw Object.assign(
      new Error(`Las imágenes no presentan relación con el tipo de producto indicado: "${expectedProductType}".`),
      { statusCode: 422, errorName: 'ProductTypeMismatch' }
    );
  }
  if (visual?.businessMatch === 'insufficient_evidence') {
    throw Object.assign(
      new Error(`Las imágenes no permiten verificar si corresponden al tipo de producto indicado: "${expectedProductType}".`),
      { statusCode: 422, errorName: 'INSUFFICIENT_VISUAL_EVIDENCE' }
    );
  }

  const extraction = validateVisualExtraction(visual, uniqueImages);
  const { inventory, workTools } = extraction;
  const context = {
    expectedProductType,
    specialObservations,
    observedProductType: visual.observedProductType,
    businessModel: visual.businessModel,
    projectionMode,
  };

  let final = null;
  if (inventory.length || workTools.length) {
    const warnings = [];
    const profile = await estimateTraditionalCommercialProfile({ inventory, workTools, context });
    let state = evaluateProfile({ profile, inventory, workTools, projectionMode });

    const safeAudit = async () => {
      try {
        return await auditTraditionalEstimate({ inventory, profile: state.profile, result: state.result, context });
      } catch (error) {
        logger?.warn({ err: error }, 'Auditoría tradicional no disponible; se aplica degradación segura.');
        warnings.push('La auditoría independiente no estuvo disponible; se aplicó una degradación prudente.');
        return null;
      }
    };

    let audit = null;
    let auditStatus = 'not_applicable';
    if (inventory.length) {
      audit = await safeAudit();
      const needsRevision = audit?.decision === 'revise' ||
        state.serverIssues.some((item) => item.severity !== 'low');
      let revised = false;
      let auditUnavailable = false;
      if (needsRevision && maxRevisions > 0) {
        try {
          const revisedProfile = await reviseTraditionalCommercialProfile({
            inventory, workTools, context, profile: state.profile,
            issues: [...state.serverIssues, ...(audit?.issues ?? [])],
          });
          state = evaluateProfile({ profile: revisedProfile, inventory, workTools, projectionMode });
          revised = true;
          const firstAudit = audit;
          audit = await safeAudit();
          if (!audit && firstAudit) {
            // Sin segunda auditoría, los hallazgos previos siguen vigentes y nada queda aprobado.
            auditUnavailable = true;
            audit = {
              ...firstAudit,
              decision: firstAudit.decision === 'insufficient_evidence' ? 'insufficient_evidence' : 'revise',
            };
          }
        } catch (error) {
          logger?.warn({ err: error }, 'La revisión comercial tradicional falló; se conserva el perfil original.');
          warnings.push('La revisión comercial falló; se conservó el perfil original con degradación segura.');
        }
      }
      if (!audit || auditUnavailable) auditStatus = 'unavailable';
      else if (audit.decision === 'approve') auditStatus = revised ? 'approved_after_revision' : 'approved';
      else auditStatus = audit.decision === 'insufficient_evidence' ? 'insufficient_evidence' : 'unresolved';
    }

    final = resolveFinal({ state, audit, auditStatus, inventory, projectionMode, validationPolicy, warnings });
  }

  const details = mapTraditionalResponse({
    originalImageCount: images.length,
    uniqueImageCount: uniqueImages.length,
    visual,
    extraction,
    final,
    projectionMode,
  });

  logger?.info({
    engineVersion: 'v2',
    uniqueImages: uniqueImages.length,
    originalImages: images.length,
    valuedGroups: details.analysisMetadata.evidence.valuedGroups,
    auditStatus: details.analysisMetadata.auditStatus,
    confidence: details.analysisMetadata.confidence,
    metricStatus: details.analysisMetadata.metricStatus,
  }, 'Análisis tradicional v2 completado');

  return details;
};
