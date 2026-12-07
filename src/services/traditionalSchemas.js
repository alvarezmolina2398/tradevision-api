/**
 * Esquemas JSON estrictos de los agentes del flujo tradicional v2.
 * Los valores desconocidos se expresan con null; el servidor valida la semántica.
 */

const strictObject = (properties) => ({
  type: 'object',
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});

const range = () => strictObject({
  minimum: { type: 'number' },
  expected: { type: 'number' },
  maximum: { type: 'number' },
});

const nullable = (schema) => ({ anyOf: [schema, { type: 'null' }] });
const stringArray = { type: 'array', items: { type: 'string' } };
const score = { type: ['integer', 'null'], minimum: 0, maximum: 100 };

export const BUSINESS_MATCH = ['match', 'mismatch', 'insufficient_evidence'];
export const BUSINESS_MODELS = ['retail', 'service', 'production', 'mixed', 'unknown'];
export const ISSUE_TARGET_TYPES = ['price', 'cost', 'turnover', 'demand', 'expenses', 'general'];
export const ISSUE_CODES = [
  'UNSUPPORTED_RESTOCK',
  'IMPLAUSIBLE_PRICE',
  'UNIT_MISMATCH',
  'IMPLAUSIBLE_COST',
  'IMPLAUSIBLE_TURNOVER',
  'DEMAND_MISMATCH',
  'EXPENSE_ALLOCATION',
  'OTHER',
];

export const VISUAL_SCHEMA = strictObject({
  businessMatch: { type: 'string', enum: BUSINESS_MATCH },
  observedProductType: { type: 'string' },
  businessModel: { type: 'string', enum: BUSINESS_MODELS },
  evidenceStatus: { type: 'string', enum: ['sufficient', 'partial', 'insufficient'] },
  zones: {
    type: 'array',
    items: strictObject({
      id: { type: 'string' },
      description: { type: 'string' },
      imageIds: stringArray,
    }),
  },
  inventoryGroups: {
    type: 'array',
    items: strictObject({
      id: { type: 'string' },
      zoneId: { type: 'string' },
      name: { type: 'string' },
      category: { type: 'string' },
      presentation: { type: 'string' },
      saleUnit: { type: 'string' },
      quantity: range(),
      quantityStatus: { type: 'string', enum: ['counted', 'estimated_visible'] },
      evidenceImageIds: stringArray,
      ambiguousOverlap: { type: 'boolean' },
      visiblePriceGTQ: { type: ['number', 'null'] },
      evidenceNote: { type: 'string' },
    }),
  },
  unquantifiableGroups: {
    type: 'array',
    items: strictObject({
      id: { type: 'string' },
      zoneId: { type: 'string' },
      name: { type: 'string' },
      reason: { type: 'string' },
      evidenceImageIds: stringArray,
    }),
  },
  workTools: {
    type: 'array',
    items: strictObject({
      id: { type: 'string' },
      description: { type: 'string' },
      quantity: { type: 'number' },
      evidenceImageIds: stringArray,
    }),
  },
  visualScores: strictObject({
    cleanliness: score,
    stocking: score,
    organization: score,
    visibility: score,
  }),
  limitations: stringArray,
});

const commercialProperties = {
  currency: { type: 'string', enum: ['GTQ'] },
  horizonDays: { type: 'integer', enum: [30] },
  prices: {
    type: 'array',
    items: strictObject({
      groupId: { type: 'string' },
      source: { type: 'string', enum: ['visible_label', 'ai_knowledge', 'unavailable'] },
      unitPrice: nullable(range()),
      costBasis: { type: 'string', enum: ['unit_cost', 'gross_margin', 'unavailable'] },
      unitAcquisitionCost: nullable(range()),
      grossMarginRate: nullable(range()),
      rationale: { type: 'string' },
    }),
  },
  turnoverByCategory: {
    type: 'array',
    items: strictObject({
      category: { type: 'string' },
      monthlyPercent: range(),
      restockAssumed: { type: 'boolean' },
      rationale: { type: 'string' },
    }),
  },
  demandReference: strictObject({
    operatingDays: { type: ['integer', 'null'] },
    averageTicketGTQ: nullable(range()),
    dailyTransactions: nullable(range()),
    scope: { type: 'string', enum: ['visible_merchandise'] },
    rationale: { type: 'string' },
  }),
  expenses: strictObject({
    additionalVariableExpenseRate: { type: ['number', 'null'] },
    attributableFixedMonthlyGTQ: { type: ['number', 'null'] },
    allocationBasis: { type: 'string', enum: ['defensible', 'not_defensible'] },
    rationale: { type: 'string' },
  }),
  workToolPrices: {
    type: 'array',
    items: strictObject({
      toolId: { type: 'string' },
      unitPrice: { type: ['number', 'null'] },
      source: { type: 'string', enum: ['ai_knowledge', 'unavailable'] },
    }),
  },
  assumptions: stringArray,
  limitations: stringArray,
};

export const COMMERCIAL_SCHEMA = strictObject(commercialProperties);

export const AUDIT_SCHEMA = strictObject({
  decision: { type: 'string', enum: ['approve', 'revise', 'insufficient_evidence'] },
  issues: {
    type: 'array',
    items: strictObject({
      code: { type: 'string', enum: ISSUE_CODES },
      severity: { type: 'string', enum: ['low', 'medium', 'high'] },
      targetType: { type: 'string', enum: ISSUE_TARGET_TYPES },
      targetId: { type: ['string', 'null'] },
      reason: { type: 'string' },
      action: { type: 'string' },
    }),
  },
  limitations: stringArray,
});
