import { SCENARIOS } from './traditionalFinancialEngine.js';
import { TRADITIONAL_AUDIT_PROMPT_VERSION } from './traditionalAuditService.js';
import { TRADITIONAL_COMMERCIAL_PROMPT_VERSION } from './traditionalCommercialService.js';
import { TRADITIONAL_VISUAL_PROMPT_VERSION } from './traditionalVisualService.js';

const SCORE_KEYS = {
  cleanliness: 'cleanlinessScore',
  stocking: 'stockingScore',
  organization: 'organizationScore',
  visibility: 'visibilityScore',
};

const toCents = (value) => Math.round(Number((value * 100).toPrecision(15)));
const displayName = ({ name, presentation }) =>
  presentation && !name.toLowerCase().includes(presentation.toLowerCase()) ? `${name}, ${presentation}` : name;

const listStatus = (known, total) => {
  if (total === 0) return 'not_applicable';
  if (known === total) return 'estimated';
  return known ? 'partial' : 'insufficient_evidence';
};

/**
 * Traduce el resultado v2 al contrato existente de `details` y añade metadatos.
 * Los campos legacy numéricos usan 0 como valor centinela cuando la métrica no es
 * estimable; `analysisMetadata.metricStatus` indica su significado real.
 */
export const mapTraditionalResponse = ({
  originalImageCount, uniqueImageCount, visual, extraction, final, projectionMode,
}) => {
  const valuedGroups = final?.valuedGroups ?? [];
  const financial = final?.financial ?? null;
  const scenarios = financial?.scenarios ?? null;
  const demand = final?.demand ?? null;
  const expected = scenarios?.expected ?? null;
  const unvaluedCount = extraction.excluded.length + extraction.unquantifiable.length + (final?.excludedGroups.length ?? 0);

  const inventoryStatus = valuedGroups.length
    ? (unvaluedCount ? 'partial' : 'estimated')
    : (visual.businessModel === 'service' && !unvaluedCount ? 'not_applicable' : 'insufficient_evidence');
  let revenueStatus = inventoryStatus === 'not_applicable' ? 'not_applicable' : 'insufficient_evidence';
  if (scenarios) revenueStatus = inventoryStatus === 'partial' ? 'partial' : 'estimated';
  const estimatedOr = (value) => (value === null || value === undefined ? revenueStatus === 'not_applicable' ? 'not_applicable' : 'insufficient_evidence' : 'estimated');

  const tools = extraction.workTools.map((tool) => ({ tool, unitPrice: final?.toolPrices.get(tool.id) ?? null }));
  const pricedTools = tools.filter(({ unitPrice }) => unitPrice !== null);
  const workTools = pricedTools.map(({ tool, unitPrice }) => ({
    description: tool.description,
    quantity: tool.quantity,
    unitPrice,
    approximatePrice: toCents(tool.quantity * unitPrice) / 100,
  }));

  const scores = extraction.visualScores;
  const evaluatedScores = Object.values(scores).filter((value) => value !== null);
  const overallStoreScore = evaluatedScores.length
    ? Math.round(evaluatedScores.reduce((total, value) => total + value, 0) / evaluatedScores.length)
    : null;
  const subtotalById = new Map((financial?.items ?? []).map((item) => [item.id, item.subtotal]));

  const metricStatus = {
    inventory: inventoryStatus,
    revenue: revenueStatus,
    ticket: scenarios ? estimatedOr(demand?.averageTicket) : revenueStatus,
    expenses: scenarios ? estimatedOr(expected.totalExpenses) : revenueStatus,
    profit: scenarios ? estimatedOr(expected.operatingProfit) : revenueStatus,
    coverage: scenarios ? (expected.coverageDays === null ? 'no_turnover' : 'estimated') : revenueStatus,
    workTools: listStatus(pricedTools.length, tools.length),
    scores: evaluatedScores.length === 4 ? 'estimated' : evaluatedScores.length ? 'partial' : 'not_evaluated',
  };

  const scenarioLegacy = (scenario) => ({
    monthlyConsumptionPercentage: scenarios?.[scenario].consumptionPercent ?? 0,
    monthlyInventoryConsumedValue: scenarios?.[scenario].revenue ?? 0,
    coverageDays: scenarios?.[scenario].coverageDays ?? 0,
  });

  const priceSources = [...new Set(valuedGroups.map((group) => group.priceSource))];
  const legacyScores = Object.fromEntries(Object.entries(SCORE_KEYS).map(([key, field]) => [field, scores[key] ?? 0]));

  return {
    productType: visual.observedProductType,
    matchesExpectedProductType: true,
    estimatedMinimumRevenue: scenarios?.minimum.revenue ?? 0,
    estimatedExpectedRevenue: expected?.revenue ?? 0,
    estimatedMaximumRevenue: scenarios?.maximum.revenue ?? 0,
    estimatedAverageTicket: scenarios ? demand?.averageTicket ?? 0 : 0,
    estimatedInventoryValue: financial?.inventory.expected ?? 0,
    estimatedInventoryCoverageDays: expected?.coverageDays ?? 0,
    estimatedMonthlyInventoryConsumptionPercentage: expected?.consumptionPercent ?? 0,
    inventoryConsumptionScenarios: Object.fromEntries(SCENARIOS.map((scenario) => [scenario, scenarioLegacy(scenario)])),
    inventoryItems: valuedGroups.map((group) => ({
      name: displayName(group),
      quantity: group.quantity.expected,
      unitPrice: group.unitPrice.expected,
      subtotal: subtotalById.get(group.id),
    })),
    estimatedWorkToolsValue: workTools.reduce((total, tool) => total + toCents(tool.approximatePrice), 0) / 100,
    workTools,
    estimatedMonthlyExpenses: expected?.totalExpenses ?? 0,
    estimatedMonthlyProfit: expected?.operatingProfit ?? 0,
    ...legacyScores,
    overallStoreScore: overallStoreScore ?? 0,
    visibleInventoryRange: financial?.inventory ?? { minimum: 0, expected: 0, maximum: 0 },
    financialScenarios: scenarios
      ? Object.fromEntries(SCENARIOS.map((scenario) => {
        const { consumptionPercent, coverageDays, ...values } = scenarios[scenario];
        return [scenario, { ...values, weightedTurnoverPercent: consumptionPercent, coverageDays }];
      }))
      : null,
    analysisMetadata: {
      engineVersion: 'v2',
      promptVersions: {
        visual: TRADITIONAL_VISUAL_PROMPT_VERSION,
        commercial: TRADITIONAL_COMMERCIAL_PROMPT_VERSION,
        audit: TRADITIONAL_AUDIT_PROMPT_VERSION,
      },
      revenueScope: 'visible_merchandise_only',
      projectionMode,
      validationPolicy: final?.validationPolicy ?? null,
      restockRemoved: final?.restockRemoved ?? false,
      businessModel: visual.businessModel,
      evidenceStatus: visual.evidenceStatus,
      priceSources,
      evidence: {
        originalImages: originalImageCount,
        uniqueImages: uniqueImageCount,
        consolidatedGroups: extraction.inventory.length,
        valuedGroups: valuedGroups.length,
        unvaluedGroups: unvaluedCount,
        ambiguousOverlapGroups: extraction.inventory.filter((group) => group.ambiguousOverlap).length,
      },
      unvaluedGroups: [
        ...extraction.excluded,
        ...extraction.unquantifiable.map(({ id, name, reason }) => ({ id, name, reason: `unquantifiable: ${reason}` })),
        ...(final?.excludedGroups ?? []),
      ],
      metricStatus,
      excludedScoreDimensions: Object.keys(SCORE_KEYS).filter((key) => scores[key] === null),
      demandCheck: final?.demandCheck ?? 'unavailable',
      confidence: final?.confidence ?? 'low',
      auditStatus: final?.auditStatus ?? 'not_applicable',
      assumptions: final?.assumptions ?? [],
      limitations: [
        'No representa ventas del negocio completo ni precios verificados externamente.',
        ...(final?.limitations ?? []),
      ],
      warnings: [...extraction.warnings, ...(final?.warnings ?? [])],
    },
  };
};
