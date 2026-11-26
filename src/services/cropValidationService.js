import { normalizeMagaText } from './magaPriceUtils.js';

const WEIGHT_BASE_UNITS = new Set(['kg', 'kgs', 'kilogramo', 'kilogramos', 'kilo', 'kilos']);

const isFiniteNonNegative = (value) => Number.isFinite(value) && value >= 0;
const isPositive = (value) => Number.isFinite(value) && value > 0;
const isPercentage = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 100;
const relativeDifference = (left, right) => {
  const mean = (left + right) / 2;
  return mean === 0 ? 0 : (Math.abs(left - right) / mean) * 100;
};
const round = (value, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;

export const normalizeBaseUnit = (unit) => {
  const normalized = normalizeMagaText(unit);
  return WEIGHT_BASE_UNITS.has(normalized) ? 'kg' : normalized;
};

/** Convierte un rendimiento a producto comercializable por hectárea y ciclo. */
export const normalizeYieldReference = (yieldReference) => {
  const scale = 10_000 / yieldReference.referenceAreaM2;
  const factor = yieldReference.basis === 'raw-harvest' ? yieldReference.transformationFactor : 1;
  const multiplier = scale * factor;
  return {
    baseUnit: normalizeBaseUnit(yieldReference.baseUnit),
    period: yieldReference.period,
    harvestsIncluded: yieldReference.harvestsIncluded,
    basis: yieldReference.basis,
    transformationFactor: yieldReference.transformationFactor,
    minimum: yieldReference.minimum * multiplier,
    expected: yieldReference.expected * multiplier,
    maximum: yieldReference.maximum * multiplier,
    technicalUpperLimit: yieldReference.technicalUpperLimit * multiplier,
    description: yieldReference.description,
  };
};

const validateYieldReference = (yieldReference, errors) => {
  if (!yieldReference || typeof yieldReference !== 'object') {
    errors.push('missing-yield-reference');
    return;
  }
  const { minimum, expected, maximum, technicalUpperLimit } = yieldReference;
  if (![minimum, expected, maximum, technicalUpperLimit].every(Number.isFinite)) {
    errors.push('non-finite-yield');
    return;
  }
  if (!(minimum > 0 && minimum <= expected && expected <= maximum)) errors.push('unordered-yield-range');
  if (maximum > technicalUpperLimit) errors.push('maximum-above-own-technical-limit');
  if (!isPositive(yieldReference.referenceAreaM2)) errors.push('invalid-reference-area');
  if (yieldReference.period !== 'cycle') errors.push('period-not-cycle');
  if (!Number.isSafeInteger(yieldReference.harvestsIncluded) || yieldReference.harvestsIncluded < 1) {
    errors.push('invalid-harvest-count');
  }
  if (!normalizeBaseUnit(yieldReference.baseUnit)) errors.push('missing-base-unit');

  const factor = yieldReference.transformationFactor;
  if (yieldReference.basis === 'raw-harvest') {
    if (!(Number.isFinite(factor) && factor > 0 && factor <= 1)) errors.push('invalid-transformation-factor');
  } else if (yieldReference.basis === 'marketable-product') {
    // Un factor sobre producto ya vendible implicaría doble transformación.
    if (factor !== null && factor !== undefined && factor !== 1) errors.push('transformation-on-marketable-product');
  } else {
    errors.push('invalid-yield-basis');
  }
  if (!errors.length) {
    const limit = normalizeYieldReference(yieldReference).technicalUpperLimit;
    if (!Number.isFinite(limit)) errors.push('non-finite-yield');
  }
};

const validatePeriods = ({ productionPeriod, nonProductionPeriod }, errors) => {
  for (const [name, period, minimum] of [
    ['productionPeriod', productionPeriod, 1],
    ['nonProductionPeriod', nonProductionPeriod, 0],
  ]) {
    const { minimumDays, maximumDays } = period ?? {};
    if (
      !Number.isSafeInteger(minimumDays) ||
      !Number.isSafeInteger(maximumDays) ||
      minimumDays < minimum ||
      maximumDays < minimumDays
    ) {
      errors.push(`invalid-${name}`);
    }
  }
  if (
    !errors.some((error) => error.endsWith('Period')) &&
    !Number.isSafeInteger(productionPeriod.maximumDays + nonProductionPeriod.maximumDays)
  ) {
    errors.push('invalid-harvest-cycle');
  }
};

/** Validaciones estructurales del perfil agronómico; devuelve la lista de errores. */
export const validateAgronomicProfile = (profile) => {
  const errors = [];
  if (!profile || typeof profile !== 'object') return ['missing-profile'];
  if (!String(profile.cropType ?? '').trim()) errors.push('missing-crop-type');
  if (!String(profile.productPresentation?.name ?? '').trim()) errors.push('missing-presentation');
  if (!String(profile.commercialUnit?.name ?? '').trim()) errors.push('missing-commercial-unit');
  const ratio = profile.commercialUnit?.baseUnitsPerCommercialUnit;
  if (ratio !== null && ratio !== undefined && !isPositive(ratio)) errors.push('invalid-commercial-unit-ratio');
  if (!isPositive(profile.landUsed?.squareMeters)) errors.push('invalid-reference-land');

  const yieldErrors = [];
  validateYieldReference(profile.yieldReference, yieldErrors);
  errors.push(...yieldErrors);
  validatePeriods(profile, errors);

  if (!isPercentage(profile.riskPercentage)) errors.push('invalid-risk-percentage');
  return errors;
};

export const validateAudit = (audit) => {
  const errors = [];
  if (!audit || typeof audit !== 'object') return ['missing-audit'];
  validateYieldReference(audit.yieldReference, errors);
  validatePeriods(audit, errors);
  return errors;
};

const cycleMidpoint = ({ productionPeriod, nonProductionPeriod }) =>
  (productionPeriod.minimumDays + nonProductionPeriod.minimumDays +
    productionPeriod.maximumDays + nonProductionPeriod.maximumDays) / 2;

/**
 * Compara solo magnitudes equivalentes (misma unidad base y período) entre el
 * estimador y el auditor. `reasons` no vacío implica revisión.
 */
export const compareWithAudit = (profile, audit, thresholds) => {
  const reasons = [];
  const warnings = [];
  const estimator = normalizeYieldReference(profile.yieldReference);
  const auditor = normalizeYieldReference(audit.yieldReference);
  const metrics = {};

  if (estimator.baseUnit !== auditor.baseUnit) {
    reasons.push(`unit-mismatch: estimador ${estimator.baseUnit}, auditor ${auditor.baseUnit}`);
    return { reasons, warnings, metrics };
  }
  if (estimator.period !== auditor.period) {
    reasons.push(`period-mismatch: estimador ${estimator.period}, auditor ${auditor.period}`);
    return { reasons, warnings, metrics };
  }

  metrics.expectedDifferencePercent = round(relativeDifference(estimator.expected, auditor.expected));
  metrics.spread = round(estimator.maximum / estimator.minimum);
  metrics.auditorSpread = round(auditor.maximum / auditor.minimum);
  metrics.cycleDifferencePercent = round(relativeDifference(cycleMidpoint(profile), cycleMidpoint(audit)));

  if (metrics.expectedDifferencePercent > thresholds.expectedDifferenceReviewPercent) {
    reasons.push(`expected-difference: ${metrics.expectedDifferencePercent}% entre esperados`);
  }
  if (metrics.spread > thresholds.spreadAnomalous) {
    reasons.push(`anomalous-spread: máximo/mínimo = ${metrics.spread}`);
  } else if (metrics.spread > thresholds.spreadReview) {
    reasons.push(`spread-review: máximo/mínimo = ${metrics.spread}`);
  } else if (metrics.spread > thresholds.spreadWarning) {
    warnings.push(`La dispersión del rendimiento (máximo/mínimo = ${metrics.spread}) requiere justificación.`);
  }
  if (estimator.maximum > auditor.technicalUpperLimit) {
    reasons.push('maximum-above-audit-limit: el máximo del estimador supera el límite técnico del auditor');
  }
  if (auditor.maximum > estimator.technicalUpperLimit) {
    reasons.push('audit-maximum-above-estimator-limit: el máximo del auditor supera el límite técnico del estimador');
  }
  if (metrics.cycleDifferencePercent > thresholds.cycleDifferenceReviewPercent) {
    reasons.push(`cycle-difference: ${metrics.cycleDifferencePercent}% entre ciclos`);
  }
  return { reasons, warnings, metrics };
};

export const expectedMarketStatus = (score) => (
  score <= 20 ? 'muy desfavorable'
    : score <= 40 ? 'desfavorable'
      : score <= 60 ? 'estable'
        : score <= 80 ? 'favorable'
          : 'muy favorable'
);

export const validatePrices = (prices) =>
  [prices?.minimum, prices?.average, prices?.maximum].every(isFiniteNonNegative) &&
  prices.minimum <= prices.average &&
  prices.average <= prices.maximum;

export const validateMarket = (market) => {
  const errors = [];
  if (!validatePrices(market?.prices)) errors.push('invalid-prices');
  if (!['retail', 'wholesale', 'farmgate'].includes(market?.salesChannel)) errors.push('invalid-sales-channel');
  const score = market?.localMarketHealth?.score;
  if (!isPercentage(score) || market.localMarketHealth.status !== expectedMarketStatus(score)) {
    errors.push('inconsistent-market-status');
  }
  return errors;
};
