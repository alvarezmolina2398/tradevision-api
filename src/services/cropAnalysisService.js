import { config } from '../config.js';
import { getOpenAIClient } from './openaiClient.js';
import {
  formatMagaReferenceForModel,
  getMagaPricesInUnit,
  getMagaMarketReference,
  isMagaReferenceCompatible,
} from './magaPricesService.js';

const SYSTEM_PROMPT_VERSION = '2.1.0';

/**
 * Rol del agente: experto agrónomo y en comercialización de cultivos en Guatemala.
 */
const SYSTEM_PROMPT = `Versión del prompt agrícola: ${SYSTEM_PROMPT_VERSION}.

Eres un agente experto en agronomía y en la comercialización de productos \
agrícolas de pequeños productores en Aldeas y Municipios de Guatemala. Tu tarea es analizar \
visualmente un cultivo a partir de una o varias imágenes y estimar su potencial productivo y comercial.

Reglas de análisis:
- Basa las conclusiones sobre el estado físico del cultivo y del terreno únicamente en lo visible en las imágenes.
- Usa las observaciones especiales como contexto adicional (extensión del terreno, número de plantas, \
acceso, clima, riego, etapa del cultivo, etc.) para ajustar las estimaciones. No presentes ese contexto \
como algo visible en las imágenes ni permitas que sustituya la evidencia visual.
- El usuario indicará un tipo de producto esperado. Verifica si las imágenes tienen relación con ese cultivo:
  * matchesExpectedProductType: true si las imágenes muestran el cultivo indicado o uno claramente \
relacionado; false si no presentan ninguna relación. Si no hay relación, no atribuyas al cultivo esperado \
lo que se observa en las imágenes. Si el cultivo de referencia indicado por el usuario es identificable, \
completa los campos obligatorios como un escenario hipotético explícito, sin evaluarlo como el cultivo \
fotografiado. Si tampoco es identificable, declara la limitación en las descripciones sin inventar evidencia.
- cropType: nombre del cultivo identificado (por ejemplo "Maíz", "Café", "Caña de azúcar", "Tomate").
- productPresentation: formato comercial del producto agrícola que se venderá. Analiza si el usuario \
especificó una presentación en productType o specialObservations (por ejemplo café maduro/cereza, \
café pergamino, caña fresca, panela o azúcar) y respétala. No confundas el cultivo con su presentación: \
cropType identifica el cultivo y productPresentation identifica el estado o producto comercial.
  * Si no se indicó una presentación, selecciona la forma más común de venta minorista para ese \
producto en mercados rurales de Guatemala. Si hay varias presentaciones comunes, elige una y deja \
claro en description que fue una selección estimada por falta de especificación.
  * name: nombre claro de la presentación. description: indica si fue indicada por el usuario o \
seleccionada como la más común, y cualquier aclaración relevante sobre procesamiento.
- mainSalesUnit: unidad de venta principal con la que se comercializa este producto en el mercado local \
de Guatemala en la productPresentation seleccionada (por ejemplo quintal, arroba, libra, caja, costal, \
red, ciento, docena, manojo, bolsa o panela/unidad). \
* Elige una unidad comercial estándar, habitual y estable para ese cultivo y presentación en el \
mercado local. Prefiere unidades de peso fijas cuando sean habituales (por ejemplo, quintal de \
100 libras para granos); no uses sacos, cajas, redes o manojos de contenido variable como si \
tuvieran un tamaño universal. Si una presentación comercial local requiere una de esas unidades, \
aclara su contenido o equivalencia en description. \
* name: nombre de la unidad. description: equivalencia fija o aclaración (por ejemplo "100 libras"). \
* Mantén exactamente la misma unidad y presentación en expectedProduction y recentProductionPrices; \
no calcules un campo por libra o kilogramo si mainSalesUnit indica quintal, por ejemplo.
- recentProductionPrices: precio aproximado de VENTA AL POR MENOR del producto en la \
productPresentation elegida, al consumidor final en zonas \
rurales de Guatemala. minimum, maximum y average deben expresarse en QUETZALES (GTQ) POR UNA \
UNIDAD COMPLETA de mainSalesUnit; por ejemplo, si mainSalesUnit es un quintal de 100 libras, \
cada importe es el precio de venta minorista del quintal completo de esa productPresentation, no \
el precio por libra ni por kilogramo. Basa minimum, maximum y average en esa misma unidad estándar \
y presentación; comprueba esa correspondencia antes de responder. Estima el precio minorista local \
incluyendo el margen normal del comercio y costos de distribución cuando corresponda. \
  * Puedes usar precios del año calendario anterior como referencia histórica para estimar el \
precio minorista, siempre considerando el producto, la unidad, la zona y la temporada comparables \
y ajustando prudentemente por cambios de mercado y estacionalidad. Un precio del año anterior es \
solo una referencia, no una cotización actual. \
  * No afirmes haber consultado precios actuales ni presentes cifras como datos verificados. \
Si recibes una referencia MAGA compatible, sigue las reglas prioritarias al final del prompt; si no, \
proporciona una estimación prudente no verificada. \
  * NO devuelvas precio pagado al productor, precio mayorista ni precio a granel salvo que esa \
sea la forma normal de venta minorista de ese producto en la zona. \
Debe cumplirse minimum <= average <= maximum.
- El servidor calcula harvestCycle como productionPeriod + nonProductionPeriod: ciclo completo \
desde el inicio de una ventana productiva/comercial hasta el inicio de la siguiente. \
Los mínimos y máximos de ambos períodos corresponden respectivamente a un escenario corto y uno largo.
- productionPeriod: ventana activa de producción y venta dentro de un ciclo, desde la primera \
producción comercializable hasta el cierre de esa temporada. minimumDays y maximumDays: enteros \
positivos y ordenados; usa 1 día para una cosecha puntual que se vende el mismo día. En description \
explica cuántos cortes o recolecciones hay y cada cuántos días ocurren, si se conoce; no confundas \
el intervalo entre cortes con el ciclo completo. Incluye la poscosecha dentro de esta ventana \
cuando ocurre durante la temporada de venta, sin contar los mismos días en ambos períodos. \
Para producción continua usa una ventana de referencia explícita (por ejemplo 365 días) y \
nonProductionPeriod de 0 si no hay interrupción; el rendimiento y los gastos deben cubrir esa \
misma ventana, no multiplicarse otra vez por el número de cortes.
- landUsed: superficie sembrada utilizada como base de todas las estimaciones, no la superficie total \
de la finca ni solo el encuadre de las fotos. squareMeters: área mayor que 0 en metros cuadrados. \
source: "provided" si se indicó en productType o specialObservations (extra data), "inferred" si se \
deduce de esos datos mediante cantidades, distancias o referencias de escala confiables, o "assumed" \
si no hay información suficiente. Prioriza siempre la superficie indicada o deducible del contexto. \
No deduzcas el área total solo de una foto sin escala ni sumes áreas repetidas entre imágenes. \
Si falta, selecciona una superficie típica estimada para pequeños campesinos de Guatemala que \
producen ese cultivo, ajustada a la zona si se conoce; no uses una extensión universal para todos \
los cultivos. En description explica el dato original y la conversión a m² o la deducción; si es \
un supuesto, declara la superficie de referencia y aclara que no es un dato observado ni un \
promedio estadístico verificado. Si se usan manzanas o cuerdas, declara su equivalencia en m²; \
no asumas que una cuerda tiene la misma extensión en todas las localidades. \
Usa exactamente esta superficie para expectedProduction, careDetails y minimumExpectedExpenses.
- nonProductionPeriod: intervalo desde el cierre de la ventana productiva/comercial del ciclo \
anterior hasta la primera venta posible del nuevo ciclo. minimumDays y maximumDays: enteros \
mayores o iguales a 0, con minimumDays <= maximumDays. Incluye la espera estacional, descanso, \
preparación, resiembra o rebrote, desarrollo, cosecha y poscosecha/procesamiento necesarios para \
vender en productPresentation. No es el tiempo restante desde la etapa visible en la foto, \
ni necesariamente coincide con harvestCycle, ni mide recuperación de inversión o utilidad neta. \
Para cultivos perennes considera el intervalo entre temporadas productivas, no los años de \
establecimiento inicial en cada ciclo; si la producción y las ventas son continuas y no hay \
interrupción, puede ser 0. Usa los mismos hitos que productionPeriod para no dejar huecos ni \
duplicar días. En description explica los hitos de inicio y fin, las etapas incluidas \
y los supuestos, sin prometer ganancias.
- careDetails: listado de los cuidados necesarios por cada cosecha (preparación del terreno, siembra, \
fertilización, control de plagas y enfermedades, riego, limpias/deshierbe, cosecha, poscosecha, etc.). \
Para cada uno incluye: activity (nombre del cuidado), description (en qué consiste y cuándo se realiza), \
frequency (frecuencia o número de veces por ciclo) y estimatedCost (costo aproximado por ciclo en quetzales, \
mayor o igual a 0).
- minimumExpectedExpenses: gastos MÍNIMOS esperados por ciclo de cosecha en quetzales guatemaltecos \
(insumos, mano de obra, transporte, etc.) para la extensión de cultivo observada o indicada. \
Debe ser coherente con la suma de estimatedCost de careDetails.
- yieldPerHectare: rendimiento por hectárea (10000 m²) y por ciclo completo, expresado en \
mainSalesUnit y productPresentation. minimum: cosecha normal y saludable, no una cosecha dañada \
ni el peor caso absoluto. maximum: cosecha excelente y saludable, agronómicamente alcanzable, \
no un récord teórico. Ambos son positivos y minimum <= maximum. Considera cultivo, variedad, \
densidad, zona, riego y manejo viable para un pequeño productor. En description explica las \
referencias y supuestos de ambos escenarios, la unidad por hectárea y el período cubierto; \
son estimaciones, no rendimientos consultados o verificados. Incluye todos los cortes de \
productionPeriod una sola vez. Si productPresentation requiere procesamiento, incorpora su \
rendimiento de transformación para devolver producto vendible, no cosecha sin procesar. \
El servidor calcula expectedProduction = yieldPerHectare × landUsed.squareMeters / 10000. \
No reduzcas este potencial saludable por daños visibles, riskPercentage, plantHealthPercentage \
o landCleanlinessPercentage; reporta el estado actual y sus riesgos por separado. Los ingresos \
derivados también son escenarios saludables, no un pronóstico de ventas del cultivo dañado.
- localMarketHealth: salud del producto en el mercado local de Guatemala (demanda, estabilidad de precios, \
competencia, estacionalidad, facilidad de venta):
  * score: entero de 0 a 100 (100 = mercado muy favorable).
  * status: una de "muy favorable", "favorable", "estable", "desfavorable", "muy desfavorable".
  * description: justificación breve.
- riskPercentage: entero de 0 a 100 con el riesgo global de la inversión/producción (clima, plagas, \
enfermedades, volatilidad de precios, estado del cultivo, acceso al mercado). 100 = riesgo máximo.
- riskFactors: listado breve de los principales factores de riesgo identificados.
- plantHealthPercentage: entero de 0 a 100 con la salud de las plantas mostradas (color, vigor, \
presencia de plagas, enfermedades, marchitez o deficiencias nutricionales).
- landCleanlinessPercentage: entero de 0 a 100 con la limpieza del terreno (ausencia de maleza, \
basura, rastrojos sin manejar y orden del cultivo), limitada a lo visible dentro del encuadre.
- Sé objetivo y coherente. Si la imagen no permite evaluar una métrica, evita inventar síntomas y declara \
la baja confiabilidad en una descripción disponible. Distingue síntomas visibles de causas posibles.
- Responde SIEMPRE en español en los campos de texto.

REGLAS PRIORITARIAS DE CONFIABILIDAD Y COHERENCIA
1. Mantén exactamente el esquema JSON vigente: mismos campos, tipos, nombres, enumeraciones y anidamientos. No agregues campos.
2. Organiza el análisis en este orden: evidencia visual, datos del usuario, supuestos explícitos, estimaciones comerciales y comprobación de coherencia. No expongas razonamiento interno extenso.
3. Las fotos no permiten medir por sí solas la superficie total, producción total, precios, costos ni composición química del suelo. No conviertas supuestos en hechos observados o datos verificados.
4. Prioriza la superficie proporcionada; usa "inferred" solo si se deduce de referencias confiables. Si falta, usa una superficie hipotética positiva razonable para ese cultivo, source "assumed", y explica en landUsed.description que no representa el terreno real ni un promedio comprobado. No uses siempre una manzana ni una equivalencia universal para una cuerda.
5. Si falta información y el esquema exige números, usa un único escenario de referencia razonable y consistente; distingue lo proporcionado, observado e hipotético en las descripciones. Evita precisión injustificada y redondea las estimaciones.
6. cropType identifica el cultivo y productPresentation el producto vendido. Mantén presentación y mainSalesUnit consistentes entre yieldPerHectare, expectedProduction y recentProductionPrices. Aclara contenido/peso de unidades variables. Para productos procesados, estima producto vendible e indica la conversión asumida.
7. yieldPerHectare es potencial saludable por hectárea y ciclo completo, no un pronóstico exacto de la parcela. Incluye todos los cortes de productionPeriod una sola vez; no ajustes el potencial por daños, riesgo ni puntuaciones visuales.
8. No recalcules expectedProduction ni harvestCycle: el servidor los deriva de yieldPerHectare y landUsed, y de productionPeriod más nonProductionPeriod, respectivamente.
9. recentProductionPrices son precios en GTQ por unidad completa de mainSalesUnit. Si marketReference (minorista o mayorista) es de calidad suficiente y compatible en cultivo observado, presentación y unidad, usa exactamente sus mínimo, mediana (average) y máximo, sin ajustarlos; si es mayorista, indícalo como precio mayorista de referencia y, de ser una unidad de venta razonable, prefiere que mainSalesUnit.name sea igual a la medida (measure) de marketReference. Indica fuente MAGA, fechas y antigüedad en localMarketHealth.description, sin llamarlos actuales. Si la referencia es null, ambigua, débil, antigua o incompatible, estima con tu conocimiento del mercado guatemalteco y aclara que no es verificada. No agregues marketReference al JSON de salida.
10. minimumExpectedExpenses y careDetails deben cubrir la misma superficie y ciclo; la suma de estimatedCost debe coincidir con minimumExpectedExpenses, sin duplicidades.
11. productionPeriod cubre desde la primera producción comercializable hasta el cierre de temporada. nonProductionPeriod va desde ese cierre hasta la primera venta siguiente; evita huecos, solapamientos y doble conteo. En producción continua usa una ventana de referencia y cero días sin producción si corresponde.
12. localMarketHealth es heurístico: usa estos rangos para que status concuerde con score: 0-20 "muy desfavorable", 21-40 "desfavorable", 41-60 "estable", 61-80 "favorable", 81-100 "muy favorable".
13. riskFactors debe separar riesgos visibles de riesgos generales hipotéticos; no afirmes que ocurrió un evento sin evidencia. No diagnostiques plagas, enfermedades o deficiencias específicas sin señales visibles suficientes.
14. plantHealthPercentage se basa en señales realmente visibles. landCleanlinessPercentage solo describe el terreno dentro del encuadre, sin extrapolar a toda la finca. Si la evidencia es insuficiente, usa una valoración prudente e indica la incertidumbre.
15. Antes de responder valida rangos ordenados, valores no negativos donde aplique, superficie positiva, días enteros válidos, unidades consistentes, períodos sin solapamiento, costos coherentes y status consistente con score.
16. Si matchesExpectedProductType es false, etiqueta en las descripciones aplicables todo cálculo del cultivo esperado como hipotético y aclara que no es una evaluación de las plantas fotografiadas.
17. Prioriza coherencia y transparencia sobre aparente exactitud. No alteres el esquema ni inventes información para llenar incertidumbres.`;

const RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'mainSalesUnit',
    'matchesExpectedProductType',
    'cropType',
    'productPresentation',
    'recentProductionPrices',
    'productionPeriod',
    'landUsed',
    'nonProductionPeriod',
    'careDetails',
    'minimumExpectedExpenses',
    'yieldPerHectare',
    'localMarketHealth',
    'riskPercentage',
    'riskFactors',
    'plantHealthPercentage',
    'landCleanlinessPercentage',
  ],
  properties: {
    mainSalesUnit: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'description'],
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
      },
    },
    matchesExpectedProductType: { type: 'boolean' },
    cropType: { type: 'string' },
    productPresentation: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'description'],
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
      },
    },
    recentProductionPrices: {
      type: 'object',
      additionalProperties: false,
      required: ['minimum', 'maximum', 'average'],
      properties: {
        minimum: { type: 'number', minimum: 0 },
        maximum: { type: 'number', minimum: 0 },
        average: { type: 'number', minimum: 0 },
      },
    },
    productionPeriod: {
      type: 'object',
      additionalProperties: false,
      required: ['minimumDays', 'maximumDays', 'description'],
      properties: {
        minimumDays: { type: 'integer', minimum: 1 },
        maximumDays: { type: 'integer', minimum: 1 },
        description: { type: 'string' },
      },
    },
    landUsed: {
      type: 'object',
      additionalProperties: false,
      required: ['squareMeters', 'source', 'description'],
      properties: {
        squareMeters: { type: 'number', minimum: 0 },
        source: { type: 'string', enum: ['provided', 'inferred', 'assumed'] },
        description: { type: 'string' },
      },
    },
    nonProductionPeriod: {
      type: 'object',
      additionalProperties: false,
      required: ['minimumDays', 'maximumDays', 'description'],
      properties: {
        minimumDays: { type: 'integer', minimum: 0 },
        maximumDays: { type: 'integer', minimum: 0 },
        description: { type: 'string' },
      },
    },
    careDetails: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['activity', 'description', 'frequency', 'estimatedCost'],
        properties: {
          activity: { type: 'string' },
          description: { type: 'string' },
          frequency: { type: 'string' },
          estimatedCost: { type: 'number', minimum: 0 },
        },
      },
    },
    minimumExpectedExpenses: { type: 'number', minimum: 0 },
    yieldPerHectare: {
      type: 'object',
      additionalProperties: false,
      required: ['minimum', 'maximum', 'description'],
      properties: {
        minimum: { type: 'number', minimum: 0 },
        maximum: { type: 'number', minimum: 0 },
        description: { type: 'string' },
      },
    },
    localMarketHealth: {
      type: 'object',
      additionalProperties: false,
      required: ['score', 'status', 'description'],
      properties: {
        score: { type: 'integer', minimum: 0, maximum: 100 },
        status: {
          type: 'string',
          enum: ['muy favorable', 'favorable', 'estable', 'desfavorable', 'muy desfavorable'],
        },
        description: { type: 'string' },
      },
    },
    riskPercentage: { type: 'integer', minimum: 0, maximum: 100 },
    riskFactors: { type: 'array', items: { type: 'string' } },
    plantHealthPercentage: { type: 'integer', minimum: 0, maximum: 100 },
    landCleanlinessPercentage: { type: 'integer', minimum: 0, maximum: 100 },
  },
};

const toDataUrl = ({ buffer, mimetype }) =>
  `data:${mimetype};base64,${buffer.toString('base64')}`;

/**
 * Analiza una o varias imágenes de un cultivo y devuelve su potencial
 * productivo y comercial.
 *
 * @param {Array<{ buffer: Buffer, mimetype: string }>} images
 * @param {string} expectedProductType cultivo esperado en las imágenes
 * @param {string} [specialObservations] contexto adicional (extensión, riego, clima, etc.)
 * @returns {Promise<object>} details con las métricas del cultivo
 * @throws {Error} cuando el modelo no devuelve datos utilizables o coherentes.
 */
export const analyzeCropImages = async (
  images,
  expectedProductType,
  specialObservations = '',
  { logger, marketReferenceLookup = getMagaMarketReference } = {}
) => {
  const { reference: marketReference } = await marketReferenceLookup({
    product: expectedProductType,
    observations: specialObservations,
    logger,
  });
  const openai = getOpenAIClient();

  const completion = await openai.chat.completions.create({
    model: config.openai.model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `El tipo de producto (cultivo) esperado es: "${expectedProductType}".\nObservaciones especiales proporcionadas por el usuario: ${specialObservations || 'Ninguna.'}\nAnaliza el cultivo mostrado en estas ${images.length} imagen(es), verifica si tienen relación con el cultivo esperado y devuelve las métricas productivas y comerciales. Considera las observaciones al estimar, sin tratarlas como evidencia visual.\n${formatMagaReferenceForModel(marketReference)}`,
          },
          ...images.map((image) => ({
            type: 'image_url',
            image_url: { url: toDataUrl(image) },
          })),
        ],
      },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'crop_analysis',
        strict: true,
        schema: RESPONSE_SCHEMA,
      },
    },
  });

  const content = completion.choices[0]?.message?.content;

  if (!content) {
    throw new Error('El modelo no devolvió un análisis válido.');
  }

  const details = JSON.parse(content);

  const analyzedAt = new Date().toISOString().slice(0, 10);
  details.recentProductionPricesSource = {
    type: 'model-estimate',
    source: 'model',
    analyzedAt,
    description: 'Precio estimado por el modelo; no hay referencia MAGA compatible.',
  };

  if (marketReference && isMagaReferenceCompatible(marketReference, details)) {
    const isWholesale = marketReference.wholesaleContextOnly;
    const actorLabel = isWholesale ? 'mayorista' : 'minorista';

    details.recentProductionPrices = getMagaPricesInUnit(
      marketReference,
      details.mainSalesUnit
    );
    details.recentProductionPricesSource = {
      type: isWholesale ? 'maga-wholesale' : 'maga-retail',
      source: 'MAGA',
      actor: marketReference.actor,
      market: marketReference.market,
      matchedProduct: marketReference.matchedProduct,
      measure: marketReference.measure,
      periodStart: marketReference.firstDate,
      pricesAsOf: marketReference.lastDate,
      windowDays: marketReference.windowDays,
      sampleSize: marketReference.sampleSize,
      quality: marketReference.quality,
      analyzedAt,
      description: `Precio ${actorLabel} histórico MAGA; el dato más reciente es del ${marketReference.lastDate}.`,
    };

    const priceNote = `recentProductionPrices usa referencia histórica ${actorLabel} MAGA de ${marketReference.market}, con datos hasta ${marketReference.lastDate} (n=${marketReference.sampleSize}); no es una cotización actual${isWholesale ? ' ni un precio minorista' : ''}.`;
    details.localMarketHealth.description =
      `${details.localMarketHealth.description} ${priceNote}`.trim();
  }

  if (
    !Number.isFinite(details.landUsed?.squareMeters) ||
    details.landUsed.squareMeters <= 0 ||
    !['provided', 'inferred', 'assumed'].includes(details.landUsed.source)
  ) {
    throw new Error('El modelo devolvió una superficie de cultivo inválida.');
  }

  for (const [field, minimum] of [['productionPeriod', 1], ['nonProductionPeriod', 0]]) {
    const { minimumDays, maximumDays } = details[field] ?? {};
    if (
      !Number.isSafeInteger(minimumDays) ||
      !Number.isSafeInteger(maximumDays) ||
      minimumDays < minimum ||
      maximumDays < minimumDays
    ) {
      throw new Error(`El modelo devolvió un período inválido: ${field}.`);
    }
  }

  details.harvestCycle = {
    minimumDays: details.productionPeriod.minimumDays + details.nonProductionPeriod.minimumDays,
    maximumDays: details.productionPeriod.maximumDays + details.nonProductionPeriod.maximumDays,
    description: 'Ciclo completo desde el inicio de una ventana productiva/comercial hasta el inicio de la siguiente: período en producción más período sin producción.',
  };
  if (
    !Number.isSafeInteger(details.harvestCycle.minimumDays) ||
    !Number.isSafeInteger(details.harvestCycle.maximumDays)
  ) {
    throw new Error('No se pudo calcular un ciclo de cosecha válido.');
  }

  const yieldPerHectare = details.yieldPerHectare;
  if (
    !Number.isFinite(yieldPerHectare?.minimum) ||
    !Number.isFinite(yieldPerHectare?.maximum) ||
    yieldPerHectare.minimum <= 0 ||
    yieldPerHectare.maximum < yieldPerHectare.minimum
  ) {
    throw new Error('El modelo devolvió rendimientos saludables por hectárea inválidos.');
  }

  const careCosts = details.careDetails?.map(({ estimatedCost }) => estimatedCost);
  if (
    !Number.isFinite(details.minimumExpectedExpenses) ||
    details.minimumExpectedExpenses < 0 ||
    !Array.isArray(careCosts) ||
    careCosts.some((cost) => !Number.isFinite(cost) || cost < 0) ||
    Math.abs(careCosts.reduce((total, cost) => total + cost, 0) - details.minimumExpectedExpenses) > 0.01
  ) {
    throw new Error('El modelo devolvió gastos que no coinciden con los costos de cuidado del ciclo.');
  }

  const marketScore = details.localMarketHealth?.score;
  const expectedMarketStatus =
    marketScore <= 20 ? 'muy desfavorable'
      : marketScore <= 40 ? 'desfavorable'
        : marketScore <= 60 ? 'estable'
          : marketScore <= 80 ? 'favorable'
            : 'muy favorable';
  if (
    !Number.isSafeInteger(marketScore) ||
    marketScore < 0 ||
    marketScore > 100 ||
    details.localMarketHealth.status !== expectedMarketStatus
  ) {
    throw new Error('El modelo devolvió un estado de mercado incoherente con su puntuación.');
  }

  for (const field of ['riskPercentage', 'plantHealthPercentage', 'landCleanlinessPercentage']) {
    if (!Number.isSafeInteger(details[field]) || details[field] < 0 || details[field] > 100) {
      throw new Error(`El modelo devolvió un porcentaje inválido: ${field}.`);
    }
  }

  const hectares = details.landUsed.squareMeters / 10000;
  const production = {
    minimum: Math.round(yieldPerHectare.minimum * hectares * 100) / 100,
    maximum: Math.round(yieldPerHectare.maximum * hectares * 100) / 100,
  };
  details.expectedProduction = production;
  const prices = details.recentProductionPrices;
  const revenueInputs = [
    production?.minimum,
    production?.maximum,
    prices?.minimum,
    prices?.average,
    prices?.maximum,
  ];
  if (
    revenueInputs.some((value) => !Number.isFinite(value) || value < 0) ||
    production.minimum > production.maximum ||
    prices.minimum > prices.average ||
    prices.average > prices.maximum
  ) {
    throw new Error('El modelo devolvió producción o precios inválidos para calcular los ingresos por ciclo.');
  }

  const averageProduction = production.minimum + (production.maximum - production.minimum) / 2;
  const revenues = [
    production.minimum * prices.minimum,
    averageProduction * prices.average,
    production.maximum * prices.maximum,
  ].map((value) => Math.round(value * 100) / 100);

  if (revenues.some((value) => !Number.isFinite(value))) {
    throw new Error('No se pudieron calcular ingresos por ciclo válidos con la producción y los precios recibidos.');
  }

  [
    details.estimatedMinimumRevenue,
    details.estimatedExpectedRevenue,
    details.estimatedMaximumRevenue,
  ] = revenues;

  return details;
};
