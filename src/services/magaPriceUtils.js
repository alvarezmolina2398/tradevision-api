const POUND_TO_KILOGRAM = 0.45359237;

const PRODUCT_ALIASES = [
  ['chile dulce', 'chile pimiento'],
];

const NON_CROP_PRODUCT_TERMS = new Set([
  'atun',
  'camaron',
  'carne',
  'cerdo',
  'filete',
  'harina',
  'leche',
  'pescado',
  'pollo',
  'queso',
  'robalo',
  'salsa',
  'tilapia',
]);

export const PRESENTATION_MARKERS = [
  ['azucar'],
  ['cereza'],
  ['conserva', 'enlatado', 'enlatada'],
  ['deshidratado', 'deshidratada'],
  ['fresco', 'fresca'],
  ['harina'],
  ['maduro', 'madura'],
  ['panela'],
  ['pergamino'],
  ['procesado', 'procesada'],
  ['seco', 'seca'],
  ['salsa'],
];

export const normalizeMagaText = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');

export const normalizeMagaAlias = (value) => {
  const normalized = normalizeMagaText(value);

  for (const [alias, canonical] of PRODUCT_ALIASES) {
    const aliasNormalized = normalizeMagaText(alias);
    if (normalized === aliasNormalized || normalized.startsWith(`${aliasNormalized} `)) {
      return {
        normalized: `${normalizeMagaText(canonical)}${normalized.slice(aliasNormalized.length)}`,
        matchedAlias: alias,
      };
    }
  }

  return { normalized, matchedAlias: null };
};

export const parseMagaPrice = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value.trim())) return null;

  const price = Number(value);
  return Number.isFinite(price) ? price : null;
};

export const isValidMagaDate = (value) =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
  new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

const parseWeight = (value) => {
  const raw = String(value ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();
  if (
    !raw ||
    /\d+(?:[.,]\d+)?\s*(?:-|–|—|a|hasta|to)\s*\d+(?:[.,]\d+)?\s*(?:kg|kilogramos?|kilos?|lb|lbs|libras?)\b/.test(raw)
  ) {
    return null;
  }

  const kilograms = [...raw.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:kg|kilogramos?|kilos?)\b/g)];
  if (kilograms.length === 1) {
    return Number(kilograms[0][1].replace(',', '.'));
  }
  if (kilograms.length > 1) return null;

  const pounds = [...raw.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:lb|lbs|libras?)\b/g)];
  if (pounds.length === 1) {
    return Number(pounds[0][1].replace(',', '.')) * POUND_TO_KILOGRAM;
  }
  if (pounds.length > 1) return null;

  return null;
};

export const parseMagaUnitKg = (measure) => {
  const normalized = normalizeMagaText(measure);
  const explicitWeight = parseWeight(measure);
  if (explicitWeight !== null && Number.isFinite(explicitWeight) && explicitWeight > 0) {
    return explicitWeight;
  }

  if (/^(?:un )?quintal$/.test(normalized)) return 100 * POUND_TO_KILOGRAM;
  if (/^arroba$/.test(normalized)) return 25 * POUND_TO_KILOGRAM;
  if (/^(?:libra|lb|lbs)$/.test(normalized)) return POUND_TO_KILOGRAM;
  if (/^(?:kilogramo|kilo|kg)$/.test(normalized)) return 1;
  return null;
};

export const getRequestedUnitKg = (unit) => {
  const unitText = `${unit?.name ?? ''} ${unit?.description ?? ''}`;
  const explicitWeight = parseWeight(unitText);
  if (explicitWeight !== null && Number.isFinite(explicitWeight) && explicitWeight > 0) {
    return explicitWeight;
  }
  return parseMagaUnitKg(unit?.name);
};

export const areMagaUnitsCompatible = (sourceMeasure, requestedUnit) => {
  const sourceNormalized = normalizeMagaText(sourceMeasure);
  const requestedNormalized = normalizeMagaText(requestedUnit?.name);
  const sourceKg = parseMagaUnitKg(sourceMeasure);
  const requestedKg = getRequestedUnitKg(requestedUnit);

  if (sourceNormalized === requestedNormalized) return { compatible: true, ratio: 1 };
  // "Caja (45 - 50 lb)" se acepta cuando se solicita "Caja": es la misma presentación.
  if (sourceKg === null && sourceNormalized.startsWith(`${requestedNormalized} `)) {
    return { compatible: true, ratio: 1 };
  }
  if (sourceKg === null || requestedKg === null) return { compatible: false, ratio: null };

  return {
    compatible: true,
    ratio: requestedKg / sourceKg,
  };
};

export const hasCompatiblePresentation = (requested, product) => {
  const requestedTokens = new Set(normalizeMagaText(requested).split(' '));
  const productTokens = new Set(normalizeMagaText(product).split(' '));

  for (const equivalents of PRESENTATION_MARKERS) {
    const requestedMarker = equivalents.find((marker) => requestedTokens.has(marker));
    if (requestedMarker && !equivalents.some((marker) => productTokens.has(marker))) {
      return false;
    }
  }

  return true;
};

export const isClearlyNonCropProduct = (product) => {
  const tokens = normalizeMagaText(product).split(' ');
  return tokens.some((token) => NON_CROP_PRODUCT_TERMS.has(token));
};

export const getProductTokens = (value) => {
  const stopWords = new Set([
    'a', 'al', 'alimento', 'cosecha', 'cultivo', 'de', 'del', 'el', 'en',
    'la', 'las', 'los', 'para', 'producto', 'produccion', 'venta',
  ]);
  return normalizeMagaText(value)
    .split(' ')
    .filter((token) => token.length > 1 && !stopWords.has(token));
};

export const calculatePercentile = (sortedValues, percentile) => {
  const position = (sortedValues.length - 1) * percentile;
  const lowerIndex = Math.floor(position);
  const fraction = position - lowerIndex;
  const lower = sortedValues[lowerIndex];
  const upper = sortedValues[Math.min(lowerIndex + 1, sortedValues.length - 1)];
  return lower + (upper - lower) * fraction;
};

export const daysBefore = (date, days) => {
  const dateValue = new Date(`${date}T00:00:00Z`);
  dateValue.setUTCDate(dateValue.getUTCDate() - days);
  return dateValue.toISOString().slice(0, 10);
};
