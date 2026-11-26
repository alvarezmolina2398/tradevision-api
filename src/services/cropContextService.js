import { createHash } from 'node:crypto';

import { normalizeMagaText, PRESENTATION_MARKERS } from './magaPriceUtils.js';

// 1 vara castellana = 0.835905 m; 1 manzana = 10,000 varas².
const VARA_METERS = 0.835905;
const SQUARE_VARA_M2 = VARA_METERS * VARA_METERS;
const MANZANA_M2 = 10_000 * SQUARE_VARA_M2;
const HECTARE_M2 = 10_000;

const DEPARTMENTS = [
  'Alta Verapaz', 'Baja Verapaz', 'Chimaltenango', 'Chiquimula', 'El Progreso', 'Escuintla',
  'Huehuetenango', 'Izabal', 'Jalapa', 'Jutiapa', 'Petén', 'Quetzaltenango', 'Quiché',
  'Retalhuleu', 'Sacatepéquez', 'San Marcos', 'Santa Rosa', 'Sololá', 'Suchitepéquez',
  'Totonicapán', 'Zacapa',
];

const SALES_UNITS = [
  ['quintal', /^(?:quintal|quintales|qq)$/],
  ['arroba', /^arrobas?$/],
  ['libra', /^(?:libras?|lb|lbs)$/],
  ['kilogramo', /^(?:kilogramos?|kilos?|kg)$/],
  ['caja', /^cajas?$/],
  ['costal', /^(?:costal|costales)$/],
  ['red', /^(?:red|redes)$/],
  ['ciento', /^cientos?$/],
  ['docena', /^docenas?$/],
  ['manojo', /^manojos?$/],
  ['bolsa', /^bolsas?$/],
  ['unidad', /^(?:unidad|unidades)$/],
];

// Palabras que, antes de "seco" o "fresco", describen clima o terreno y no la presentación.
const NON_PRESENTATION_CONTEXT = new Set([
  'clima', 'temporada', 'epoca', 'tiempo', 'zona', 'terreno', 'suelo', 'ambiente', 'verano', 'invierno',
]);

const PRODUCTION_SYSTEMS = [
  ['greenhouse', 'invernadero', /\binvernaderos?\b/],
  ['macrotunnel', 'macrotúnel', /\bmacro ?tuneles?\b/],
  ['hydroponic', 'hidroponía', /\bhidroponi\w*/],
  ['organic', 'orgánico', /\borganic\w*/],
];

const IRRIGATION = [
  ['rainfed', 'sin riego (temporal)', /\bsin riego\b|\bde temporal\b|\bsolo lluvia\b|\bsecano\b/],
  ['drip', 'riego por goteo', /\bgoteo\b/],
  ['sprinkler', 'riego por aspersión', /\baspersion\b/],
  ['irrigated', 'con riego', /\briegos?\b|\bregad\w*/],
];

const VARIETY_STOP_WORDS = new Set(['sin', 'con', 'en', 'de', 'y', 'para', 'riego', 'por', 'a', 'el', 'la']);

const toAreaText = (value) => String(value ?? '')
  .normalize('NFD')
  .replace(/\p{Diacritic}/gu, '')
  .toLowerCase()
  .replace(/(\d)[.,](\d{3})(?!\d)/g, '$1$2')
  .replace(/(\d),(\d)/g, '$1.$2');

const NUMBER = '(\\d+(?:\\.\\d+)?)';
const LENGTH_UNIT = '(m|mts?|metros?|varas?)';
const unitArea = (unit) => (unit.startsWith('v') ? SQUARE_VARA_M2 : 1);
const roundArea = (value) => Math.round(value * 100) / 100;

/**
 * Extrae la superficie del texto del usuario con equivalencias conocidas.
 * Nunca usa imágenes ni convierte cuerdas sin medida explícita.
 */
export const parseAreaFromText = (text) => {
  let remaining = toAreaText(text);
  const findings = [];
  const warnings = [];

  const consume = (regex, build) => {
    remaining = remaining.replace(regex, (match, ...groups) => {
      findings.push({ ...build(groups), text: match.trim() });
      return ' '.repeat(match.length);
    });
  };

  consume(
    new RegExp(`(?:${NUMBER}\\s*)?cuerdas?\\s*(?:de\\s*)?${NUMBER}\\s*(?:x|por|\\*)\\s*${NUMBER}\\s*${LENGTH_UNIT}\\b`, 'g'),
    ([count, width, length, unit]) => {
      const squareMeters = Number(count ?? 1) * Number(width) * Number(length) * unitArea(unit);
      return {
        squareMeters,
        source: 'inferred',
        description: `${count ?? 1} cuerda(s) de ${width} × ${length} ${unit} = ${roundArea(squareMeters)} m²`,
      };
    }
  );
  consume(
    new RegExp(`${NUMBER}\\s*(?:m|mts?|metros?|varas?)?\\s*(?:x|por|\\*)\\s*${NUMBER}\\s*${LENGTH_UNIT}\\b`, 'g'),
    ([width, length, unit]) => {
      const squareMeters = Number(width) * Number(length) * unitArea(unit);
      return {
        squareMeters,
        source: 'inferred',
        description: `${width} × ${length} ${unit} = ${roundArea(squareMeters)} m²`,
      };
    }
  );
  consume(
    new RegExp(`${NUMBER}\\s*(?:m2|m²|mts2|mt2|metros? cuadrados?)(?![a-z0-9])`, 'g'),
    ([value]) => ({
      squareMeters: Number(value),
      source: 'provided',
      description: `${value} m²`,
    })
  );
  consume(
    new RegExp(`${NUMBER}\\s*varas? cuadradas?\\b`, 'g'),
    ([value]) => ({
      squareMeters: Number(value) * SQUARE_VARA_M2,
      source: 'provided',
      description: `${value} varas² (1 vara = ${VARA_METERS} m) = ${roundArea(Number(value) * SQUARE_VARA_M2)} m²`,
    })
  );
  consume(
    new RegExp(`${NUMBER}\\s*(?:ha|has|hectareas?)\\b`, 'g'),
    ([value]) => ({
      squareMeters: Number(value) * HECTARE_M2,
      source: 'provided',
      description: `${value} ha (1 ha = 10,000 m²) = ${roundArea(Number(value) * HECTARE_M2)} m²`,
    })
  );
  consume(
    new RegExp(`${NUMBER}\\s*(?:mz|manzanas?)\\b`, 'g'),
    ([value]) => ({
      squareMeters: Number(value) * MANZANA_M2,
      source: 'provided',
      description: `${value} manzana(s) (1 manzana = 10,000 varas² ≈ ${roundArea(MANZANA_M2)} m²) = ${roundArea(Number(value) * MANZANA_M2)} m²`,
    })
  );

  if (/\bcuerdas?\b/.test(remaining)) {
    warnings.push('Se mencionan cuerdas sin medida explícita; no se convierten porque su extensión varía por localidad.');
  }

  const valid = findings.filter(({ squareMeters }) => Number.isFinite(squareMeters) && squareMeters > 0);
  const distinct = new Set(valid.map(({ squareMeters }) => roundArea(squareMeters)));
  if (distinct.size > 1) {
    warnings.push('El texto menciona varias superficies distintas; se usa una superficie hipotética de referencia.');
    return { area: null, warnings };
  }
  if (!valid.length) return { area: null, warnings };

  const [finding] = valid;
  return {
    area: {
      squareMeters: roundArea(finding.squareMeters),
      source: finding.source,
      description: finding.source === 'provided'
        ? `Superficie indicada por el usuario ("${finding.text}"): ${finding.description}.`
        : `Superficie deducida del texto del usuario ("${finding.text}"): ${finding.description}.`,
    },
    warnings,
  };
};

const findPresentation = (productType, observations) => {
  const found = [];
  const scan = (text, filterContext) => {
    const tokens = normalizeMagaText(text).split(' ');
    tokens.forEach((token, index) => {
      const equivalents = PRESENTATION_MARKERS.find((markers) => markers.includes(token));
      if (!equivalents) return;
      if (filterContext && NON_PRESENTATION_CONTEXT.has(tokens[index - 1])) return;
      if (!found.includes(equivalents[0])) found.push(equivalents[0]);
    });
  };
  scan(productType, false);
  scan(observations, true);
  return found.length ? found.join(' ') : null;
};

const findZone = (normalizedText) => DEPARTMENTS.find((department) =>
  new RegExp(`(^| )${normalizeMagaText(department)}( |$)`).test(normalizedText)
) ?? null;

const findOption = (options, normalizedText, fallback) => {
  const match = options.find(([, , regex]) => regex.test(normalizedText));
  return match
    ? { value: match[0], label: match[1], source: 'provided' }
    : { ...fallback, source: 'default' };
};

const findVariety = (normalizedText) => {
  const match = normalizedText.match(/\bvariedad(?:es)? (.+)$/);
  if (!match) return null;
  const words = [];
  for (const word of match[1].split(' ')) {
    if (VARIETY_STOP_WORDS.has(word) || words.length === 3) break;
    words.push(word);
  }
  return words.length ? words.join(' ') : null;
};

const findSalesUnit = (normalizedText) => {
  const match = normalizedText.match(/\b(?:por|en|el|la) ([a-z]+)\b/g) ?? [];
  for (const phrase of match) {
    const word = phrase.split(' ')[1];
    const unit = SALES_UNITS.find(([, regex]) => regex.test(word));
    if (unit) return unit[0];
  }
  return null;
};

/**
 * Normaliza las entradas textuales del flujo crop. El resultado no incluye imágenes
 * ni evaluaciones visuales y es la única entrada de los agentes financieros.
 */
export const normalizeCropContext = ({ productType, specialObservations = '' }) => {
  const requestedCrop = String(productType ?? '').trim();
  const observations = String(specialObservations ?? '').trim();
  const combined = normalizeMagaText(`${requestedCrop} ${observations}`);
  const { area, warnings } = parseAreaFromText(`${requestedCrop} ${observations}`);

  return {
    country: 'Guatemala',
    requestedCrop,
    cropKey: normalizeMagaText(requestedCrop),
    presentation: findPresentation(requestedCrop, observations),
    zone: findZone(combined),
    productionSystem: findOption(PRODUCTION_SYSTEMS, combined, {
      value: 'conventional', label: 'convencional de campo abierto',
    }),
    irrigation: findOption(IRRIGATION, combined, {
      value: 'unspecified', label: 'no especificado (manejo de referencia razonable, sin riego tecnificado)',
    }),
    variety: findVariety(combined),
    salesUnit: findSalesUnit(combined),
    area,
    warnings,
    observations,
  };
};

const DEFAULT_CONTEXT_TEXT = `Contexto agrícola predeterminado (aplícalo a lo no indicado):
- País: Guatemala. Productor: pequeño productor rural.
- Tecnología baja a intermedia, convencional; sin invernadero, hidroponía ni agricultura intensiva.
- Variedad convencional representativa si no se especifica.
- No asumir riego tecnificado; usar manejo de referencia razonable para el cultivo.
- Fertilización convencional. Mano de obra familiar o local.
- Estado productivo saludable bajo condiciones habituales.
- Presentación: la indicada; si falta, una presentación comercial habitual declarada como supuesta.`;

/** Texto determinista del contexto normalizado para los agentes sin imágenes. */
export const formatCropContextForModel = (context) => [
  `Cultivo solicitado: "${context.requestedCrop}".`,
  `Presentación indicada: ${context.presentation ?? 'no indicada'}.`,
  `Zona: ${context.zone ?? 'no indicada'}.`,
  `Sistema productivo: ${context.productionSystem.label} (${context.productionSystem.source === 'provided' ? 'indicado' : 'predeterminado'}).`,
  `Riego: ${context.irrigation.label} (${context.irrigation.source === 'provided' ? 'indicado' : 'predeterminado'}).`,
  `Variedad: ${context.variety ?? 'no indicada'}.`,
  `Unidad de venta indicada: ${context.salesUnit ?? 'no indicada'}.`,
  DEFAULT_CONTEXT_TEXT,
].join('\n');

const hash = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);

/**
 * Clave canónica del perfil agronómico. Incluye solo supuestos materiales y versiones;
 * nunca imágenes, puntuaciones visuales, precios ni superficie del usuario.
 */
export const buildCropProfileKeys = (context, { promptVersion, schemaVersion, model }) => {
  const base = {
    country: 'GT',
    crop: context.cropKey,
    presentation: context.presentation,
    productionSystem: context.productionSystem.value,
    irrigation: context.irrigation.value,
    period: 'cycle',
    promptVersion,
    schemaVersion,
    model,
  };
  const key = JSON.stringify({
    ...base, zone: context.zone, variety: context.variety, salesUnit: context.salesUnit,
  });
  const relaxedKey = JSON.stringify(base);
  return { key, relaxedKey, profileId: hash(key) };
};
