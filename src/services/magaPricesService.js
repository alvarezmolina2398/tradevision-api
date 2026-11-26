import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  areMagaUnitsCompatible,
  calculatePercentile,
  daysBefore,
  getRequestedUnitKg,
  getProductTokens,
  hasCompatiblePresentation,
  isClearlyNonCropProduct,
  normalizeMagaAlias,
  normalizeMagaText,
} from './magaPriceUtils.js';

const DEFAULT_INDEX_DIRECTORY = fileURLToPath(new URL('../data/generated/', import.meta.url));
const DEFAULT_POINTER_PATH = path.join(DEFAULT_INDEX_DIRECTORY, 'preciosmaga-index.json');
const MINIMUM_SAMPLE_SIZE = 30;
const MINIMUM_SAMPLE_DATES = 5;
const PRICE_WINDOWS = [365, 730];
const RETAIL_ACTORS = new Set(['minorista']);
const WHOLESALE_ACTOR = 'mayorista';
const FALLBACK_LOG_INTERVAL_MS = 60_000;

let cachedIndex;
let sqliteImport;
const lastFallbackLogs = new Map();

const report = (logger, reason, error, details = {}) => {
  if (!logger) return;
  const now = Date.now();
  const lastReportedAt = lastFallbackLogs.get(reason) ?? 0;
  if (now - lastReportedAt < FALLBACK_LOG_INTERVAL_MS) return;
  lastFallbackLogs.set(reason, now);
  const context = error ? { ...details, err: error, reason } : { ...details, reason };
  logger.warn(context, 'Referencia de precios MAGA no disponible; se usará la estimación habitual.');
};

const loadSqlite = async () => {
  sqliteImport ??= import('node:sqlite');
  return sqliteImport;
};

const closeCachedIndex = () => {
  cachedIndex?.database.close();
  cachedIndex = undefined;
};

export const closeMagaPriceIndex = closeCachedIndex;

const readIndex = async ({ pointerPath = process.env.MAGA_INDEX_POINTER || DEFAULT_POINTER_PATH } = {}) => {
  let pointerContent;
  try {
    pointerContent = await readFile(pointerPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { reason: 'index-not-built' };
    throw error;
  }

  const pointer = JSON.parse(pointerContent);
  if (
    pointer.schemaVersion !== 1 ||
    typeof pointer.databaseFile !== 'string' ||
    path.basename(pointer.databaseFile) !== pointer.databaseFile ||
    !pointer.databaseFile.endsWith('.sqlite')
  ) {
    throw new Error('El puntero al índice MAGA no es válido.');
  }

  const indexDirectory = path.resolve(path.dirname(pointerPath));
  const databasePath = path.resolve(indexDirectory, pointer.databaseFile);
  if (!databasePath.startsWith(`${indexDirectory}${path.sep}`)) {
    throw new Error('La ruta del índice MAGA sale del directorio generado.');
  }

  if (pointer.sourceFile) {
    try {
      const sourceStats = await stat(pointer.sourceFile);
      if (
        sourceStats.size !== pointer.sourceSize ||
        sourceStats.mtimeMs !== pointer.sourceMtimeMs
      ) {
        return { reason: 'source-changed' };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  if (cachedIndex?.pointerPath === pointerPath && cachedIndex.pointerContent === pointerContent) {
    return { database: cachedIndex.database, pointer: cachedIndex.pointer };
  }

  const { DatabaseSync } = await loadSqlite();
  let database;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true });
    const integrity = database.prepare('PRAGMA quick_check').get();
    const indexMetadata = database.prepare(
      "SELECT value FROM metadata WHERE key = 'sourceHash'"
    ).get();
    if (
      integrity.quick_check !== 'ok' ||
      JSON.parse(indexMetadata?.value ?? 'null') !== pointer.sourceHash
    ) {
      throw new Error('La verificación de integridad del índice MAGA falló.');
    }
  } catch (error) {
    try {
      database?.close();
    } catch {
      // Preserve the original index error.
    }
    throw error;
  }

  closeCachedIndex();
  cachedIndex = { pointerPath, pointerContent, pointer, database };
  return { database, pointer };
};

const searchExactProduct = (database, productName) =>
  database.prepare(`
    SELECT product_normalized, product
    FROM product_catalog
    WHERE product_normalized = ?
  `).all(productName);

const MAXIMUM_PRODUCT_CANDIDATES = 50;

// Un nombre genérico como "Tomate" o ambiguo como "Tomate de cocina" devuelve todas
// las variantes del catálogo; luego se elige la de menor precio.
const findProducts = (database, requestedProduct) => {
  const normalized = normalizeMagaText(requestedProduct);
  if (!normalized) return { reason: 'empty-product' };

  const exact = searchExactProduct(database, normalized);
  if (exact.length === 1) {
    return { products: exact, matchType: 'exact' };
  }

  const alias = normalizeMagaAlias(requestedProduct);
  if (alias.matchedAlias) {
    const aliasMatch = searchExactProduct(database, alias.normalized);
    if (aliasMatch.length === 1) {
      return { products: aliasMatch, matchType: 'alias', alias: alias.matchedAlias };
    }
  }

  const tokens = getProductTokens(requestedProduct);
  if (!tokens.length) return { reason: 'no-exact-or-alias-match' };

  const candidates = tokens.length === 1
    ? database.prepare(`
      SELECT product_normalized, product
      FROM product_catalog
      WHERE product_normalized = ? OR product_normalized LIKE ?
      ORDER BY product_normalized
      LIMIT ${MAXIMUM_PRODUCT_CANDIDATES}
    `).all(tokens[0], `${tokens[0]} %`)
    : database.prepare(`
      SELECT product_normalized, product
      FROM product_catalog
      WHERE ${tokens.map(() => 'instr(product_normalized, ?) > 0').join(' AND ')}
      ORDER BY product_normalized
      LIMIT ${MAXIMUM_PRODUCT_CANDIDATES}
    `).all(...tokens);

  if (!candidates.length) {
    return { reason: tokens.length === 1 ? 'no-exact-or-alias-match' : 'no-product-match' };
  }
  return {
    products: candidates,
    matchType: candidates.length === 1 ? 'flexible' : 'lowest-price',
  };
};

const requestedMarkets = (groups, contextText) => {
  const normalizedContext = normalizeMagaText(contextText);
  const explicitMarkets = [...new Set(groups
    .filter(({ market_normalized: marketNormalized }) =>
      marketNormalized && normalizedContext.includes(marketNormalized)
    )
    .map(({ market }) => market))];
  if (explicitMarkets.length) return { markets: explicitMarkets };

  const markets = [...new Set(groups.map(({ market }) => market))];
  return markets.length ? { markets } : { reason: 'no-market-match' };
};

const requestedUnit = (groups, contextText) => {
  const normalizedContext = normalizeMagaText(contextText);
  const explicitlyNamed = groups.filter(({ measure_normalized: measureNormalized }) =>
    measureNormalized && normalizedContext.includes(measureNormalized)
  );

  if (explicitlyNamed.length === 1) {
    return {
      unit: { name: explicitlyNamed[0].measure, description: explicitlyNamed[0].measure },
      measures: explicitlyNamed,
    };
  }

  const knownUnits = [
    { name: 'quintal', description: '100 libras' },
    { name: 'arroba', description: '25 libras' },
    { name: 'libra', description: '1 libra' },
    { name: 'kilogramo', description: '1 kilogramo' },
  ];
  const explicitUnit = knownUnits.find(({ name }) => {
    const unitToken = normalizeMagaText(name);
    return new RegExp(`(^| )${unitToken}( |$)`).test(normalizedContext);
  });
  if (explicitUnit) {
    const compatible = groups.filter(({ measure }) =>
      areMagaUnitsCompatible(measure, explicitUnit).compatible
    );
    if (compatible.length) return { unit: explicitUnit, measures: compatible };
    return { reason: 'incompatible-measure' };
  }

  if (groups.length === 1) {
    return {
      unit: { name: groups[0].measure, description: groups[0].measure },
      measures: groups,
    };
  }
  return { reason: 'ambiguous-measure' };
};

const dateWithinDays = (date, anchor, days) => date >= daysBefore(anchor, days) && date <= anchor;

const summarizePrices = (rows, marketReference, now) => {
  const latestDate = rows
    .map(({ date }) => date)
    .filter((date) => date <= now)
    .sort()
    .at(-1);
  if (!latestDate) return { reason: 'no-current-dated-prices' };

  if (latestDate < daysBefore(now, PRICE_WINDOWS[1])) {
    return { reason: 'stale-prices' };
  }

  // Si una fecha tiene varios precios (repetidos), se conserva el menor.
  const lowestPerDate = new Map();
  for (const row of rows) {
    if (row.date > now) continue;
    const current = lowestPerDate.get(row.date);
    if (!current || row.price_gtq < current.price_gtq) lowestPerDate.set(row.date, row);
  }
  const sortedRows = [...lowestPerDate.values()]
    .sort((left, right) => left.date.localeCompare(right.date));
  let sample = [];
  let selectedWindow;
  let sufficientSample = false;

  for (const windowDays of PRICE_WINDOWS) {
    const candidate = sortedRows.filter(({ date }) => dateWithinDays(date, now, windowDays));
    const candidateDates = new Set(candidate.map(({ date }) => date)).size;
    if (candidate.length >= MINIMUM_SAMPLE_SIZE && candidateDates >= MINIMUM_SAMPLE_DATES) {
      sample = candidate;
      selectedWindow = windowDays;
      sufficientSample = true;
      break;
    }
  }

  if (!sufficientSample) return { reason: 'insufficient-sample' };
  const unique = new Map(
    sample.map(({ date, price_gtq: price }) => [`${date}:${price}`, { date, price }])
  );
  sample = [...unique.values()];
  const distinctDates = new Set(sample.map(({ date }) => date)).size;
  if (sample.length < MINIMUM_SAMPLE_SIZE || distinctDates < MINIMUM_SAMPLE_DATES) {
    return { reason: 'insufficient-sample' };
  }

  const sortedPrices = sample.map(({ price }) => price).sort((left, right) => left - right);
  const minimum = calculatePercentile(sortedPrices, 0.1);
  const average = calculatePercentile(sortedPrices, 0.5);
  const maximum = calculatePercentile(sortedPrices, 0.9);
  if (
    ![minimum, average, maximum].every((price) => Number.isFinite(price) && price > 0) ||
    minimum > average ||
    average > maximum ||
    maximum / minimum > 5
  ) {
    return { reason: 'invalid-or-highly-volatile-sample' };
  }

  return {
    reference: {
      source: 'MAGA',
      matchType: marketReference.matchType,
      requestedProduct: marketReference.requestedProduct,
      matchedProduct: marketReference.matchedProduct,
      actor: marketReference.actor,
      market: marketReference.market,
      measure: marketReference.measure,
      currency: 'GTQ',
      minimum: Math.round(minimum * 100) / 100,
      average: Math.round(average * 100) / 100,
      maximum: Math.round(maximum * 100) / 100,
      sampleSize: sample.length,
      distinctDates,
      firstDate: sample.map(({ date }) => date).sort()[0],
      lastDate: latestDate,
      windowDays: selectedWindow,
      quality: sample.length >= 90 && distinctDates >= 30 && selectedWindow === 365
        ? 'high'
        : 'medium',
      wholesaleContextOnly: marketReference.wholesaleContextOnly,
      unitKg: marketReference.unitKg,
    },
  };
};

const queryRows = (database, product, actor, market, measures, now) => {
  const measureNames = measures.map(({ measure_normalized: measure }) => measure);
  const placeholders = measureNames.map(() => '?').join(', ');
  return database.prepare(`
    SELECT date, price_gtq, measure_normalized
    FROM prices
    WHERE product_normalized = ?
      AND actor_normalized = ?
      AND market_normalized = ?
      AND measure_normalized IN (${placeholders})
      AND date <= ?
  `).all(
    product.product_normalized,
    actor.actor_normalized,
    market.market_normalized,
    ...measureNames,
    now
  );
};

export const isMagaReferenceCompatible = (reference, details) =>
  details?.matchesExpectedProductType === true &&
  isMagaReferenceCompatibleWithScenario(reference, {
    cropType: details.cropType,
    presentationName: details.productPresentation?.name,
    unit: details.mainSalesUnit,
  });

// Compatibilidad basada solo en el escenario textual (cultivo, presentación y unidad);
// no depende de ninguna evaluación visual.
export const isMagaReferenceCompatibleWithScenario = (reference, { cropType, presentationName, unit }) => {
  if (
    !reference ||
    isClearlyNonCropProduct(reference.matchedProduct) ||
    !hasCompatiblePresentation(presentationName, reference.matchedProduct)
  ) {
    return false;
  }

  const requestedCrop = normalizeMagaText(cropType);
  const expectedCrop = normalizeMagaText(reference.requestedProduct);
  const matchedProduct = normalizeMagaText(reference.matchedProduct);
  const cropTokens = getProductTokens(cropType);
  const expectedTokens = getProductTokens(reference.requestedProduct);
  const productTokens = new Set(getProductTokens(reference.matchedProduct));
  const cropMatchesExpected = requestedCrop === expectedCrop ||
    (cropTokens.length > 0 && cropTokens.every((token) => expectedTokens.includes(token))) ||
    (cropTokens.length > 0 && cropTokens.every((token) => productTokens.has(token)));

  if (!cropMatchesExpected || !matchedProduct) return false;
  return getMagaPricesInUnit(reference, unit) !== null;
};

export const getMagaPricesInUnit = (reference, unit) => {
  const compatibility = areMagaUnitsCompatible(reference?.measure, unit);
  if (
    !compatibility.compatible ||
    ![reference.minimum, reference.average, reference.maximum]
      .every((price) => Number.isFinite(price) && price >= 0)
  ) {
    return null;
  }

  return {
    minimum: Math.round(reference.minimum * compatibility.ratio * 100) / 100,
    average: Math.round(reference.average * compatibility.ratio * 100) / 100,
    maximum: Math.round(reference.maximum * compatibility.ratio * 100) / 100,
  };
};

const collectProductReferences = (
  database, product, matchType, requestedProduct, contextText, now
) => {
  const references = [];
  const reasons = [];

  if (isClearlyNonCropProduct(product.product)) {
    return { references, reasons: ['non-crop-product'] };
  }
  if (!hasCompatiblePresentation(contextText, product.product)) {
    return { references, reasons: ['incompatible-presentation'] };
  }

  const groups = database.prepare(`
    SELECT actor, actor_normalized, market, market_normalized, measure,
      measure_normalized, unit_kg, COUNT(*) AS sample_size, MAX(date) AS latest_date
    FROM prices
    WHERE product_normalized = ?
      AND date <= ?
    GROUP BY actor_normalized, market_normalized, measure_normalized
  `).all(product.product_normalized, now);

  const retailGroups = groups.filter(({ actor_normalized: actor }) => RETAIL_ACTORS.has(actor));
  const wholesaleContextOnly = retailGroups.length === 0;
  const relevantGroups = wholesaleContextOnly
    ? groups.filter(({ actor_normalized: actor }) => actor === WHOLESALE_ACTOR)
    : retailGroups;
  if (!relevantGroups.length) {
    return { references, reasons: ['no-compatible-retail-or-wholesale-actor'] };
  }

  const marketChoice = requestedMarkets(relevantGroups, contextText);
  if (!marketChoice.markets) return { references, reasons: [marketChoice.reason] };

  for (const market of marketChoice.markets) {
    const marketGroups = relevantGroups.filter((group) => group.market === market);
    const unitChoice = requestedUnit(marketGroups, contextText);
    // Sin unidad indicada se evalúa cada medida por separado y se compara solo entre iguales.
    const unitChoices = unitChoice.unit
      ? [unitChoice]
      : unitChoice.reason === 'ambiguous-measure'
        ? marketGroups.map((group) => ({
          unit: { name: group.measure, description: group.measure },
          measures: [group],
        }))
        : [];
    if (!unitChoices.length) {
      reasons.push(unitChoice.reason);
      continue;
    }

    for (const choice of unitChoices) {
      const compatibleGroups = marketGroups.filter((group) =>
        areMagaUnitsCompatible(group.measure, choice.unit).compatible
      );
      if (!compatibleGroups.length) {
        reasons.push('incompatible-measure');
        continue;
      }

      const matchingActor = compatibleGroups[0];
      if (compatibleGroups.some(({ actor_normalized: actor }) => actor !== matchingActor.actor_normalized)) {
        reasons.push('ambiguous-actor');
        continue;
      }

      const unit = { name: choice.unit.name, description: choice.unit.description };
      const rows = queryRows(
        database, product, matchingActor, matchingActor, choice.measures, now
      ).map(({ date, price_gtq: price, measure_normalized: sourceMeasure }) => {
        const sourceGroup = choice.measures.find(
          ({ measure_normalized: measure }) => measure === sourceMeasure
        );
        const ratio = areMagaUnitsCompatible(sourceGroup.measure, unit).ratio ?? 1;
        return { date, price_gtq: price * ratio };
      });

      const summary = summarizePrices(rows, {
        requestedProduct,
        matchedProduct: product.product,
        matchType,
        actor: matchingActor.actor,
        market: matchingActor.market,
        measure: unit.name,
        unitKg: getRequestedUnitKg(unit),
        wholesaleContextOnly,
      }, now);

      if (summary.reference) references.push(summary.reference);
      else reasons.push(summary.reason);
    }
  }

  return { references, reasons };
};

// Solo se comparan precios de la misma medida; se usa la medida con más datos y,
// dentro de ella, la variante/mercado con el menor precio mediano.
const pickLowestPriceReference = (references) => {
  if (!references.length) return null;

  const sampleByMeasure = new Map();
  for (const { measure, sampleSize } of references) {
    sampleByMeasure.set(measure, (sampleByMeasure.get(measure) ?? 0) + sampleSize);
  }
  const [dominantMeasure] = [...sampleByMeasure.entries()]
    .sort((left, right) => right[1] - left[1])[0];

  const [lowest] = references
    .filter(({ measure }) => measure === dominantMeasure)
    .sort((left, right) =>
      left.average - right.average ||
      left.matchedProduct.localeCompare(right.matchedProduct)
    );
  return lowest;
};

export const getMagaMarketReference = async ({
  product,
  observations = '',
  now = new Date().toISOString().slice(0, 10),
  pointerPath,
  logger,
} = {}) => {
  try {
    const { database, reason: indexReason } = await readIndex({ pointerPath });
    if (!database) {
      report(logger, indexReason);
      return { reference: null, reason: indexReason };
    }

    const match = findProducts(database, product);
    if (!match.products) {
      report(logger, match.reason);
      return { reference: null, reason: match.reason };
    }

    const contextText = `${product} ${observations}`;
    const references = [];
    const reasons = [];
    for (const candidate of match.products) {
      const result = collectProductReferences(
        database, candidate, match.matchType, product, contextText, now
      );
      references.push(...result.references);
      reasons.push(...result.reasons);
    }

    const reference = pickLowestPriceReference(references);
    if (!reference) {
      const reason = reasons[0] ?? 'no-product-match';
      report(logger, reason);
      return { reference: null, reason };
    }

    return { reference, reason: 'matched' };
  } catch (error) {
    closeCachedIndex();
    report(logger, 'index-unavailable', error);
    return { reference: null, reason: 'index-unavailable' };
  }
};

export const formatMagaReferenceForModel = (reference) => {
  if (!reference) return 'marketReference: null (sin referencia MAGA compatible).';

  const useRestriction = reference.wholesaleContextOnly
    ? 'Referencia histórica mayorista compatible; se usará como precio de referencia de recentProductionPrices, no es una cotización actual ni un precio minorista.'
    : 'Referencia histórica minorista compatible; no es una cotización actual.';

  return `marketReference MAGA (contexto interno validado): ${JSON.stringify({
    source: reference.source,
    matchType: reference.matchType,
    requestedProduct: reference.requestedProduct,
    matchedProduct: reference.matchedProduct,
    actor: reference.actor,
    market: reference.market,
    measure: reference.measure,
    currency: reference.currency,
    minimum: reference.minimum,
    average: reference.average,
    maximum: reference.maximum,
    sampleSize: reference.sampleSize,
    firstDate: reference.firstDate,
    lastDate: reference.lastDate,
    quality: reference.quality,
  })}. ${useRestriction}`;
};
