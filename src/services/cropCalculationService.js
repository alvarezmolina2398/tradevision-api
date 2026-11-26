import { getRequestedUnitKg, normalizeMagaText } from './magaPriceUtils.js';
import { normalizeYieldReference } from './cropValidationService.js';

const round2 = (value) => Math.round(value * 100) / 100;

const STANDARD_WEIGHT_UNITS = {
  quintal: { name: 'quintal', description: '100 libras' },
  arroba: { name: 'arroba', description: '25 libras' },
  libra: { name: 'libra', description: '1 libra' },
  kilogramo: { name: 'kilogramo', description: '1 kilogramo' },
};

const STANDARD_COUNT_UNITS = { unidad: 1, unidades: 1, docena: 12, docenas: 12, ciento: 100, cientos: 100 };
const COUNT_BASE_UNITS = new Set(['unidad', 'unidades']);

/** Prioridad: superficie del texto (provided / inferred) > superficie hipotética del perfil. */
export const resolveArea = (context, profile) => context.area ?? {
  squareMeters: profile.landUsed.squareMeters,
  source: 'assumed',
  description: `${profile.landUsed.description} Superficie hipotética de referencia; no representa una medición de la parcela.`.trim(),
};

/**
 * Resuelve la unidad comercial y su equivalencia con la unidad base del rendimiento.
 * Las unidades estándar se convierten en el servidor; las variables solo con la
 * equivalencia declarada; si no hay equivalencia, se usa la unidad base.
 */
export const resolveCommercialUnit = (context, profile, warnings) => {
  const { baseUnit } = normalizeYieldReference(profile.yieldReference);
  const profileUnit = profile.commercialUnit;
  const declaredRatio = profileUnit.baseUnitsPerCommercialUnit;
  let unit;

  if (baseUnit === 'kg') {
    const requestedStandard = STANDARD_WEIGHT_UNITS[context.salesUnit];
    if (requestedStandard) {
      unit = {
        ...requestedStandard,
        baseUnitsPerCommercialUnit: getRequestedUnitKg(requestedStandard),
        conversionSource: 'server-standard',
      };
    } else {
      const serverKg = getRequestedUnitKg(profileUnit);
      if (Number.isFinite(serverKg) && serverKg > 0) {
        if (Number.isFinite(declaredRatio) && Math.abs(declaredRatio - serverKg) / serverKg > 0.02) {
          warnings.push(`La equivalencia declarada para ${profileUnit.name} (${declaredRatio} kg) se reemplazó por la estándar (${round2(serverKg)} kg).`);
        }
        unit = {
          name: profileUnit.name,
          description: profileUnit.description,
          baseUnitsPerCommercialUnit: serverKg,
          conversionSource: 'server-standard',
        };
      } else if (Number.isFinite(declaredRatio) && declaredRatio > 0) {
        unit = {
          name: profileUnit.name,
          description: `${profileUnit.description} (equivalencia supuesta por el modelo: ${declaredRatio} kg por ${profileUnit.name})`.trim(),
          baseUnitsPerCommercialUnit: declaredRatio,
          conversionSource: 'model-declared',
        };
        warnings.push(`La equivalencia de ${profileUnit.name} (${declaredRatio} kg) es un supuesto del modelo, no un estándar verificado.`);
      }
    }
    unit ??= {
      ...STANDARD_WEIGHT_UNITS.kilogramo,
      baseUnitsPerCommercialUnit: 1,
      conversionSource: 'base-unit',
    };
  } else {
    const unitName = normalizeMagaText(profileUnit.name);
    const standardCount = COUNT_BASE_UNITS.has(baseUnit) ? STANDARD_COUNT_UNITS[unitName] : undefined;
    if (standardCount) {
      unit = {
        name: profileUnit.name,
        description: profileUnit.description,
        baseUnitsPerCommercialUnit: standardCount,
        conversionSource: 'server-standard',
      };
    } else if (unitName === baseUnit) {
      unit = { name: profileUnit.name, description: profileUnit.description, baseUnitsPerCommercialUnit: 1, conversionSource: 'base-unit' };
    } else if (Number.isFinite(declaredRatio) && declaredRatio > 0) {
      unit = {
        name: profileUnit.name,
        description: `${profileUnit.description} (equivalencia supuesta por el modelo: ${declaredRatio} ${baseUnit} por ${profileUnit.name})`.trim(),
        baseUnitsPerCommercialUnit: declaredRatio,
        conversionSource: 'model-declared',
      };
      warnings.push(`La equivalencia de ${profileUnit.name} (${declaredRatio} ${baseUnit}) es un supuesto del modelo, no un estándar verificado.`);
    } else {
      unit = { name: baseUnit, description: `1 ${baseUnit}`, baseUnitsPerCommercialUnit: 1, conversionSource: 'base-unit' };
    }
  }

  if (unit.conversionSource === 'base-unit' && normalizeMagaText(profileUnit.name) !== normalizeMagaText(unit.name)) {
    warnings.push(`La unidad ${profileUnit.name} no tiene un contenido conocido; los cálculos se expresan en ${unit.name}.`);
  }
  if (
    context.salesUnit &&
    !STANDARD_WEIGHT_UNITS[context.salesUnit] &&
    !normalizeMagaText(unit.name).split(' ').some((word) => word.replace(/s$/, '') === context.salesUnit)
  ) {
    warnings.push(`La unidad indicada (${context.salesUnit}) no tiene una equivalencia conocida con ${baseUnit}; se usa ${unit.name}.`);
  }
  return unit;
};

/**
 * Cálculos finales deterministas. Mantiene precisión completa y redondea a centavos
 * solo al presentar cada valor.
 */
export const calculateCropFinancials = ({ profile, area, unit, prices }) => {
  const yieldReference = normalizeYieldReference(profile.yieldReference);
  const hectares = area.squareMeters / 10_000;
  const ratio = unit.baseUnitsPerCommercialUnit;

  const productionBase = {
    minimum: yieldReference.minimum * hectares,
    expected: yieldReference.expected * hectares,
    maximum: yieldReference.maximum * hectares,
  };
  const production = {
    minimum: productionBase.minimum / ratio,
    expected: productionBase.expected / ratio,
    maximum: productionBase.maximum / ratio,
  };

  const revenues = [
    production.minimum * prices.minimum,
    production.expected * prices.average,
    production.maximum * prices.maximum,
  ].map(round2);

  const result = {
    yieldPerHectare: {
      minimum: round2(yieldReference.minimum / ratio),
      expected: round2(yieldReference.expected / ratio),
      maximum: round2(yieldReference.maximum / ratio),
      description: `${yieldReference.description} Potencial saludable habitual de producto comercializable en ${unit.name} por hectárea y ciclo (${yieldReference.harvestsIncluded} corte(s) incluidos); estimación no verificada.`.trim(),
    },
    expectedProduction: {
      minimum: round2(production.minimum),
      expected: round2(production.expected),
      maximum: round2(production.maximum),
    },
    harvestCycle: {
      minimumDays: profile.productionPeriod.minimumDays + profile.nonProductionPeriod.minimumDays,
      maximumDays: profile.productionPeriod.maximumDays + profile.nonProductionPeriod.maximumDays,
      description: 'Ciclo completo desde el inicio de una ventana productiva/comercial hasta el inicio de la siguiente: período en producción más período sin producción.',
    },
    estimatedMinimumRevenue: revenues[0],
    estimatedExpectedRevenue: revenues[1],
    estimatedMaximumRevenue: revenues[2],
    yieldReference,
  };

  const numbers = [
    ...Object.values(result.expectedProduction),
    ...revenues,
  ];
  if (numbers.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new Error('No se pudieron calcular producción o ingresos válidos para el escenario.');
  }
  return result;
};
