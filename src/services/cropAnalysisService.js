import { config } from '../config.js';
import {
  AGRONOMIC_PROMPT_VERSION,
  AGRONOMIC_SCHEMA_VERSION,
  estimateAgronomicProfile,
} from './cropAgronomicService.js';
import { analyzeCropImagesLegacy } from './cropAnalysisLegacyService.js';
import { auditAgronomicScenario, reviewAgronomicProfile } from './cropAuditService.js';
import {
  calculateCropFinancials,
  resolveArea,
  resolveCommercialUnit,
} from './cropCalculationService.js';
import { buildCropProfileKeys, normalizeCropContext } from './cropContextService.js';
import { estimateCropMarket } from './cropMarketService.js';
import { defaultCropProfileStore } from './cropProfileService.js';
import {
  compareWithAudit,
  validateAgronomicProfile,
  validateAudit,
  validateMarket,
} from './cropValidationService.js';
import { analyzeCropVisual } from './cropVisualService.js';
import {
  getMagaMarketReference,
  getMagaPricesInUnit,
  isMagaReferenceCompatibleWithScenario,
} from './magaPricesService.js';

export const CROP_PROMPT_VERSION = AGRONOMIC_PROMPT_VERSION;

const CHANNEL_LABELS = { retail: 'minorista', wholesale: 'mayorista', farmgate: 'al productor en finca' };

const unavailableError = (reasons) => Object.assign(
  new Error('No se pudo obtener una estimación agronómica internamente válida para el cultivo.'),
  { reasons }
);

const buildRecord = ({ keys, context, profile, consistencyStatus, auditSummary, reviewedAt = null }) => ({
  key: keys.key,
  relaxedKey: keys.relaxedKey,
  profileId: keys.profileId,
  profileVersion: null,
  source: 'model-knowledge',
  verificationStatus: 'unverified',
  consistencyStatus,
  modelConfidence: profile.confidence,
  promptVersion: AGRONOMIC_PROMPT_VERSION,
  schemaVersion: AGRONOMIC_SCHEMA_VERSION,
  model: config.crop.textModel || config.openai.model,
  createdAt: new Date().toISOString(),
  reviewedAt,
  // Solo supuestos normalizados; nunca las observaciones completas del usuario.
  scenario: {
    crop: context.cropKey,
    presentation: context.presentation,
    zone: context.zone,
    productionSystem: context.productionSystem.value,
    irrigation: context.irrigation.value,
    variety: context.variety,
    salesUnit: context.salesUnit,
  },
  assumptions: profile.assumptions,
  auditSummary,
  profile,
});

/**
 * Perfil reutilizable o estimador + auditor independientes, comparación y una
 * revisión acotada. Solo los perfiles consistentes se guardan.
 */
const resolveAgronomicProfile = async ({ context, profileStore }) => {
  const keys = buildCropProfileKeys(context, {
    promptVersion: AGRONOMIC_PROMPT_VERSION,
    schemaVersion: AGRONOMIC_SCHEMA_VERSION,
    model: config.crop.textModel || config.openai.model,
  });
  const cached = profileStore.get(keys.key);
  if (cached) return { record: cached, reused: true, warnings: [] };

  return profileStore.resolveOnce(keys.key, async () => {
    const existing = profileStore.get(keys.key);
    if (existing) return { record: existing, reused: true, warnings: [] };

    const [estimation, auditResult] = await Promise.allSettled([
      estimateAgronomicProfile(context),
      auditAgronomicScenario(context),
    ]);
    const thresholds = config.crop.consensus;
    const profile = estimation.status === 'fulfilled' ? estimation.value : null;
    const audit = auditResult.status === 'fulfilled' ? auditResult.value : null;
    const profileErrors = profile ? validateAgronomicProfile(profile) : ['estimator-unavailable'];
    const auditErrors = audit ? validateAudit(audit) : ['audit-unavailable'];
    const auditSummary = {
      reviewed: false,
      auditErrors,
      auditorYield: auditErrors.length ? null : audit.yieldReference,
      crossCheck: audit?.crossCheck ?? null,
      limitations: audit?.limitations ?? [],
    };

    let candidate = profileErrors.length ? null : profile;
    let reasons = profileErrors.map((error) => `structural: ${error}`);
    let comparison = { reasons: [], warnings: [], metrics: {} };

    if (!auditErrors.length && profile) {
      if (!profileErrors.length) {
        comparison = compareWithAudit(profile, audit, thresholds);
        reasons = comparison.reasons;
      }
      if (!reasons.length) {
        const record = profileStore.save(buildRecord({
          keys, context, profile, consistencyStatus: 'consistent',
          auditSummary: { ...auditSummary, ...comparison },
        }));
        return { record, reused: false, warnings: comparison.warnings };
      }

      auditSummary.reviewed = true;
      auditSummary.initialReasons = reasons;
      try {
        const review = await reviewAgronomicProfile({ context, profile, audit, reasons });
        const reviewErrors = validateAgronomicProfile(review.profile);
        auditSummary.resolution = review.resolution;
        if (!reviewErrors.length) {
          candidate = review.profile;
          comparison = compareWithAudit(review.profile, audit, thresholds);
          reasons = comparison.reasons;
          if (!reasons.length && review.resolution?.status === 'resolved') {
            const record = profileStore.save(buildRecord({
              keys, context, profile: review.profile, consistencyStatus: 'consistent',
              auditSummary: { ...auditSummary, ...comparison }, reviewedAt: new Date().toISOString(),
            }));
            return { record, reused: false, warnings: comparison.warnings };
          }
          if (!reasons.length) reasons = ['review-unresolved'];
        } else {
          reasons = [...reasons, ...reviewErrors.map((error) => `review-structural: ${error}`)];
        }
      } catch (error) {
        reasons = [...reasons, `review-failed: ${error.message}`];
      }
    } else {
      reasons = [...reasons, ...auditErrors.map((error) => `audit: ${error}`)];
    }

    const compatible = profileStore.findCompatible(keys.relaxedKey);
    if (compatible) {
      return {
        record: compatible,
        reused: true,
        warnings: ['Se reutilizó un perfil compatible previo porque la estimación nueva no alcanzó consenso.'],
        reasons,
      };
    }
    if (!candidate) throw unavailableError(reasons);

    return {
      record: buildRecord({
        keys, context, profile: candidate, consistencyStatus: 'provisional',
        auditSummary: { ...auditSummary, ...comparison, reasons },
        reviewedAt: auditSummary.reviewed ? new Date().toISOString() : null,
      }),
      reused: false,
      reasons,
      warnings: [
        ...comparison.warnings,
        'Estimación provisional: el estimador y el auditor no alcanzaron consenso; usar con cautela.',
      ],
    };
  });
};

const resolvePrices = ({ reference, lookupReason, scenario, market, analyzedAt }) => {
  if (reference && isMagaReferenceCompatibleWithScenario(reference, scenario)) {
    const isWholesale = reference.wholesaleContextOnly;
    const actorLabel = isWholesale ? 'mayorista' : 'minorista';
    return {
      prices: getMagaPricesInUnit(reference, scenario.unit),
      channel: isWholesale ? 'wholesale' : 'retail',
      source: {
        type: isWholesale ? 'maga-wholesale' : 'maga-retail',
        source: 'MAGA',
        actor: reference.actor,
        market: reference.market,
        matchedProduct: reference.matchedProduct,
        measure: reference.measure,
        periodStart: reference.firstDate,
        pricesAsOf: reference.lastDate,
        windowDays: reference.windowDays,
        sampleSize: reference.sampleSize,
        quality: reference.quality,
        salesChannel: isWholesale ? 'wholesale' : 'retail',
        analyzedAt,
        description: `Precio ${actorLabel} histórico MAGA; el dato más reciente es del ${reference.lastDate}.`,
      },
      note: `recentProductionPrices usa referencia histórica ${actorLabel} MAGA de ${reference.market}, con datos hasta ${reference.lastDate} (n=${reference.sampleSize}); no es una cotización actual${isWholesale ? ' ni un precio minorista' : ''}.`,
    };
  }

  return {
    prices: market.prices,
    channel: market.salesChannel,
    source: {
      type: 'model-estimate',
      source: 'model',
      salesChannel: market.salesChannel,
      fallbackReason: reference ? 'incompatible-reference' : lookupReason ?? 'no-reference',
      analyzedAt,
      description: `Precio ${CHANNEL_LABELS[market.salesChannel]} estimado por el modelo; no hay referencia MAGA compatible. ${market.priceDescription}`.trim(),
    },
    note: null,
  };
};

const analyzeCropImagesV3 = async (
  images,
  expectedProductType,
  specialObservations,
  { logger, marketReferenceLookup = getMagaMarketReference, profileStore = defaultCropProfileStore } = {}
) => {
  const context = normalizeCropContext({ productType: expectedProductType, specialObservations });

  // Las ramas financieras reciben solo el contexto textual; nunca imágenes ni la salida visual.
  const [visual, agronomic, lookup] = await Promise.all([
    analyzeCropVisual({ expectedProductType: context.requestedCrop, images }),
    resolveAgronomicProfile({ context, profileStore }),
    marketReferenceLookup({ product: expectedProductType, observations: specialObservations, logger }),
  ]);

  const { record } = agronomic;
  const { profile } = record;
  const warnings = [...context.warnings, ...agronomic.warnings];
  const area = resolveArea(context, profile);
  const unit = resolveCommercialUnit(context, profile, warnings);
  const presentation = {
    name: profile.productPresentation.name,
    description: profile.productPresentation.description,
  };
  const scenario = { cropType: profile.cropType, presentationName: presentation.name, unit };
  const compatibleReference = lookup.reference &&
    isMagaReferenceCompatibleWithScenario(lookup.reference, scenario) ? lookup.reference : null;

  const market = await estimateCropMarket({
    cropType: profile.cropType,
    presentation,
    unit,
    zone: context.zone,
    marketReference: compatibleReference,
  });
  const marketErrors = validateMarket(market);
  if (marketErrors.length) {
    throw new Error(`El agente de mercado devolvió datos incoherentes: ${marketErrors.join(', ')}.`);
  }

  const analyzedAt = new Date().toISOString().slice(0, 10);
  const priceResolution = resolvePrices({
    reference: lookup.reference,
    lookupReason: lookup.reason,
    scenario,
    market,
    analyzedAt,
  });
  const financial = calculateCropFinancials({ profile, area, unit, prices: priceResolution.prices });

  if (area.source === 'assumed') {
    warnings.push('La superficie es hipotética; la producción no corresponde a una medición de la parcela.');
  }
  if (!visual.matchesExpectedProductType) {
    warnings.push('Las imágenes no coinciden con el cultivo solicitado; el escenario financiero corresponde al cultivo solicitado y no a las plantas fotografiadas.');
  }
  if (!visual.evidenceSufficient) {
    warnings.push('Las imágenes no permiten evaluar con confianza la salud y limpieza; las puntuaciones visuales son prudentes, no mediciones.');
  }
  if (priceResolution.channel !== 'farmgate') {
    warnings.push(`Los ingresos son potencial bruto al canal ${CHANNEL_LABELS[priceResolution.channel]}, no el precio efectivamente recibido por el productor.`);
  }

  const localMarketHealth = {
    ...market.localMarketHealth,
    description: [market.localMarketHealth.description, priceResolution.note].filter(Boolean).join(' '),
  };

  logger?.info({
    cropProfileId: record.profileId,
    profileVersion: record.profileVersion,
    profileReused: agronomic.reused,
    consistencyStatus: record.consistencyStatus,
    auditMetrics: record.auditSummary?.metrics,
    auditReasons: agronomic.reasons ?? record.auditSummary?.reasons ?? [],
    areaSource: area.source,
    unit: unit.name,
    unitConversion: unit.conversionSource,
    priceSource: priceResolution.source.type,
    priceFallbackReason: priceResolution.source.fallbackReason,
    promptVersion: CROP_PROMPT_VERSION,
  }, 'Estimación agrícola v3 completada');

  // Mapeo explícito: la salida visual solo aporta sus tres campos públicos.
  return {
    mainSalesUnit: { name: unit.name, description: unit.description },
    matchesExpectedProductType: visual.matchesExpectedProductType,
    cropType: profile.cropType,
    productPresentation: presentation,
    recentProductionPrices: priceResolution.prices,
    recentProductionPricesSource: priceResolution.source,
    productionPeriod: profile.productionPeriod,
    landUsed: area,
    nonProductionPeriod: profile.nonProductionPeriod,
    harvestCycle: financial.harvestCycle,
    yieldPerHectare: financial.yieldPerHectare,
    expectedProduction: financial.expectedProduction,
    estimatedMinimumRevenue: financial.estimatedMinimumRevenue,
    estimatedExpectedRevenue: financial.estimatedExpectedRevenue,
    estimatedMaximumRevenue: financial.estimatedMaximumRevenue,
    localMarketHealth,
    riskPercentage: profile.riskPercentage,
    riskFactors: profile.riskFactors,
    plantHealthPercentage: visual.plantHealthPercentage,
    landCleanlinessPercentage: visual.landCleanlinessPercentage,
    estimationMetadata: {
      engineVersion: CROP_PROMPT_VERSION,
      scenarioType: 'healthy-typical-potential',
      source: record.source,
      verificationStatus: record.verificationStatus,
      consistencyStatus: record.consistencyStatus,
      profileId: record.profileId,
      profileVersion: record.profileVersion,
      profileReused: agronomic.reused,
      modelConfidence: record.modelConfidence,
      areaSource: area.source,
      isHypothetical: area.source === 'assumed',
      yieldReference: financial.yieldReference,
      commercialUnit: {
        name: unit.name,
        baseUnit: financial.yieldReference.baseUnit,
        baseUnitsPerCommercialUnit: unit.baseUnitsPerCommercialUnit,
        conversionSource: unit.conversionSource,
      },
      priceChannel: priceResolution.channel,
      audit: {
        reviewed: record.auditSummary?.reviewed ?? false,
        metrics: record.auditSummary?.metrics ?? {},
        reasons: agronomic.reasons ?? record.auditSummary?.reasons ?? [],
      },
      visualConfidence: visual.visualConfidence,
      visualEvidenceSufficient: visual.evidenceSufficient,
      visualIdentifiedCrop: visual.identifiedCrop,
      visualObservations: visual.visualObservations,
      assumptions: record.assumptions,
      warnings,
    },
  };
};

/**
 * Analiza un cultivo. Con `CROP_ANALYSIS_ENGINE=v2` usa el prompt único anterior (rollback).
 *
 * @param {Array<{ buffer: Buffer, mimetype: string }>} images
 * @param {string} expectedProductType cultivo indicado por el usuario
 * @param {string} [specialObservations] contexto textual adicional
 * @returns {Promise<object>} details del flujo crop
 */
export const analyzeCropImages = (images, expectedProductType, specialObservations = '', options = {}) =>
  (options.engine ?? config.crop.engine) === 'v2'
    ? analyzeCropImagesLegacy(images, expectedProductType, specialObservations, options)
    : analyzeCropImagesV3(images, expectedProductType, specialObservations, options);
