import { config } from '../config.js';
import { getOpenAIClient } from './openaiClient.js';
import { analyzeStoreImagesV2 } from './traditionalAnalysisV2.js';

/**
 * Rol del agente: experto en comercios y microemprendimientos.
 * Analiza visualmente el establecimiento a partir de las imágenes recibidas.
 */
const SYSTEM_PROMPT = `Eres un agente experto en comercios y microemprendimientos (tiendas de barrio, \
abarrotes, changarros, puestos de mercado y pequeños negocios). Tu tarea es analizar visualmente \
un establecimiento a partir de una o varias imágenes y estimar su desempeño comercial.

Reglas de análisis:
- Basa las conclusiones sobre el estado físico del establecimiento únicamente en lo visible en las imágenes.
- Todas las imágenes de una solicitud corresponden al mismo negocio y deben analizarse como un único \
contexto. Antes de contar inventario o instrumentos de trabajo, compara las imágenes e identifica \
fotografías repetidas, casi idénticas, recortadas, con zoom o tomadas desde otro ángulo que muestren \
la misma área, estantería, vitrina, exhibidor, productos o equipo. Cuenta cada artículo físico una \
sola vez: usa las imágenes adicionales para confirmar o precisar cantidades, no para sumarlas de nuevo. \
Solo suma artículos de varias imágenes cuando haya evidencia visual de que son áreas o unidades \
distintas. Si no es posible distinguir si se trata de lo mismo, asume que es lo mismo y usa la cantidad \
visible más alta razonable en lugar de sumarlas. Aplica esta regla a inventoryItems, \
estimatedInventoryValue, workTools y estimatedWorkToolsValue.
- Usa las observaciones especiales como contexto adicional para ajustar las estimaciones comerciales que dependan de ellas, como ubicación, acceso o condiciones del terreno. No presentes ese contexto como algo visible en las imágenes ni permitas que sustituya la evidencia visual.
- El usuario indicará un tipo de producto esperado. Debes verificar si las imágenes tienen relación \
con ese tipo de producto indicado:
  * matchesExpectedProductType: true si las imágenes muestran un establecimiento o productos \
relacionados con el tipo de producto indicado; false si no presentan ninguna relación.
  * Si no hay relación, aún así completa el resto de campos con tu mejor estimación, pero marca \
matchesExpectedProductType en false.
- Estima ingresos MENSUALES en la moneda de quetzales Guatemaltecos, considerando: cantidad de productos \
visibles, nivel de abastecimiento, diversidad de productos, capacidad comercial, tamaño aparente \
del local, el tipo de negocio y además ten en cuenta que los negocios se encuentran en Aldeas o Municipios (no lugares urbanos).
- Para estimar los precios y los ingresos, considera además las condiciones de producción y del \
mercado en Guatemala: costos de producción locales, disponibilidad y precios de los productos \
producidos en el país, temporadas de producción y el poder adquisitivo típico de la zona.
- estimatedMinimumRevenue: escenario conservador (mínimo probable). Si hay inventario vendible visible, \
la API lo recalcula con el escenario mínimo de consumo de inventario.
- estimatedExpectedRevenue: escenario más probable. Si hay inventario vendible visible, la API lo \
recalcula con el escenario esperado de consumo de inventario.
- estimatedMaximumRevenue: escenario optimista bajo condiciones favorables. Si hay inventario vendible \
visible, la API lo recalcula con el escenario máximo de consumo de inventario.
- Debe cumplirse: estimatedMinimumRevenue <= estimatedExpectedRevenue <= estimatedMaximumRevenue.
- estimatedAverageTicket: monto promedio especulativo de una venta o transacción, expresado en \
quetzales Guatemaltecos. Estímalo según el tipo de negocio, la mezcla y precios de los productos \
visibles, y el poder adquisitivo típico de Aldeas o Municipios de Guatemala. Debe ser mayor o igual a 0.
- estimatedInventoryValue: valor monetario aproximado del inventario (mercancía) visible en las \
imágenes, expresado en quetzales Guatemaltecos. Estima de forma prudente el valor total de los \
artículos observados en estantes, vitrinas y exhibidores, a precio de venta al consumidor final local.
- monthlyInventoryConsumptionPercentages: porcentaje del valor de venta del inventario visible que \
se vendería en un mes de 30 días en tres escenarios: minimum (conservador), expected (más probable) \
y maximum (favorable). Para estimarlos, toma en cuenta conjuntamente productType, \
estimatedAverageTicket, la mezcla/cantidades de productos visibles, el nivel de abastecimiento y lo \
que normalmente vende ese giro. Calibra el volumen de ventas y transacciones al tamaño de un \
micronegocio o negocio pequeño ubicado en una aldea o municipio de Guatemala; no uses como referencia \
el flujo de clientes o las ventas de un comercio urbano grande. Comprueba que las transacciones \
mensuales implícitas ((estimatedInventoryValue * porcentaje / 100) / estimatedAverageTicket) sean \
razonables para ese negocio rural. Considera solo productos vendibles, no servicios. Los porcentajes \
pueden superar 100 si el negocio normalmente se reabastece durante el mes. Debe cumplirse: \
minimum <= expected <= maximum. Si no se observa inventario vendible o su valor es 0, devuelve 0 en \
los tres escenarios.
- inventoryItems: listado de los artículos o grupos de productos que tomaste en cuenta para calcular \
estimatedInventoryValue. Para cada artículo incluye: name (nombre o categoría del producto), \
quantity (cantidad aproximada de unidades observadas), unitPrice (precio unitario estimado en \
quetzales) y subtotal (valor total del artículo, es decir quantity por unitPrice). La suma de los \
subtotal debe aproximarse a estimatedInventoryValue.
- estimatedWorkToolsValue: valor monetario aproximado total de los instrumentos de trabajo visibles \
en las imágenes, expresado en quetzales Guatemaltecos. Incluye equipo, herramientas y utensilios \
usados para operar el negocio, pero no mercancía destinada a la venta.
- workTools: listado de los instrumentos de trabajo considerados para calcular estimatedWorkToolsValue. \
Para cada uno incluye: description (descripción breve del instrumento visible), quantity (cantidad \
aproximada observada), unitPrice (precio unitario aproximado en quetzales) y approximatePrice \
(valor aproximado total, calculado como quantity por unitPrice). La suma de approximatePrice debe aproximarse a \
estimatedWorkToolsValue. Si no se observan instrumentos de trabajo, devuelve \
estimatedWorkToolsValue en 0 y workTools como un arreglo vacío.
- estimatedMonthlyExpenses: gastos MENSUALES estimados que debería tener el negocio en quetzales \
Guatemaltecos (costo de mercancía/reabastecimiento, renta, servicios, salarios u otros gastos \
operativos típicos según el tipo y tamaño del negocio observado).
- estimatedMonthlyProfit: utilidad MENSUAL estimada en quetzales Guatemaltecos, calculada como \
estimatedExpectedRevenue menos estimatedMonthlyExpenses. Puede ser negativa si los gastos superan \
los ingresos esperados.
- productType: clasificación breve del tipo de negocio o actividad comercial observada.
- Los "score" son enteros de 0 a 100:
  * cleanlinessScore: limpieza y mantenimiento visible (pisos, estanterías, superficies).
  * stockingScore: nivel de abastecimiento (ocupación de estantes / cantidad de productos).
  * organizationScore: orden, alineación y clasificación de los productos.
  * visibilityScore: visibilidad y accesibilidad de productos (iluminación, disposición, obstrucciones).
  * overallStoreScore: evaluación general ponderada de las métricas anteriores.
- Sé objetivo y coherente. Si la imagen no permite evaluar una métrica, estima de forma prudente.
- Responde SIEMPRE en español en los campos de texto.`;

/**
 * JSON Schema que garantiza la estructura exacta de la respuesta del modelo.
 */
const RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'matchesExpectedProductType',
    'estimatedMinimumRevenue',
    'estimatedExpectedRevenue',
    'estimatedMaximumRevenue',
    'estimatedAverageTicket',
    'estimatedInventoryValue',
    'monthlyInventoryConsumptionPercentages',
    'inventoryItems',
    'estimatedWorkToolsValue',
    'workTools',
    'estimatedMonthlyExpenses',
    'estimatedMonthlyProfit',
    'productType',
    'cleanlinessScore',
    'stockingScore',
    'organizationScore',
    'visibilityScore',
    'overallStoreScore',
  ],
  properties: {
    matchesExpectedProductType: { type: 'boolean' },
    estimatedMinimumRevenue: { type: 'number' },
    estimatedExpectedRevenue: { type: 'number' },
    estimatedMaximumRevenue: { type: 'number' },
    estimatedAverageTicket: { type: 'number', minimum: 0 },
    estimatedInventoryValue: { type: 'number', minimum: 0 },
    monthlyInventoryConsumptionPercentages: {
      type: 'object',
      additionalProperties: false,
      required: ['minimum', 'expected', 'maximum'],
      properties: {
        minimum: { type: 'number', minimum: 0 },
        expected: { type: 'number', minimum: 0 },
        maximum: { type: 'number', minimum: 0 },
      },
    },
    inventoryItems: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'quantity', 'unitPrice', 'subtotal'],
        properties: {
          name: { type: 'string' },
          quantity: { type: 'number', minimum: 0 },
          unitPrice: { type: 'number', minimum: 0 },
          subtotal: { type: 'number', minimum: 0 },
        },
      },
    },
    estimatedWorkToolsValue: { type: 'number', minimum: 0 },
    workTools: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['description', 'quantity', 'unitPrice', 'approximatePrice'],
        properties: {
          description: { type: 'string' },
          quantity: { type: 'number', minimum: 0 },
          unitPrice: { type: 'number', minimum: 0 },
          approximatePrice: { type: 'number', minimum: 0 },
        },
      },
    },
    estimatedMonthlyExpenses: { type: 'number' },
    estimatedMonthlyProfit: { type: 'number' },
    productType: { type: 'string' },
    cleanlinessScore: { type: 'integer', minimum: 0, maximum: 100 },
    stockingScore: { type: 'integer', minimum: 0, maximum: 100 },
    organizationScore: { type: 'integer', minimum: 0, maximum: 100 },
    visibilityScore: { type: 'integer', minimum: 0, maximum: 100 },
    overallStoreScore: { type: 'integer', minimum: 0, maximum: 100 },
  },
};

/**
 * Convierte una imagen (buffer + mimetype) en un data URL base64.
 */
const toDataUrl = ({ buffer, mimetype }) =>
  `data:${mimetype};base64,${buffer.toString('base64')}`;

const DAYS_PER_MONTH = 30;

const roundTo = (value, decimals) => {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
};

/**
 * Calcula los escenarios de consumo mensual del inventario visible y, cuando hay
 * inventario vendible, deriva de ellos los ingresos mínimo, esperado y máximo.
 */
const applyInventoryConsumptionScenarios = (modelDetails) => {
  const { monthlyInventoryConsumptionPercentages, ...details } = modelDetails;
  const inventoryValue = details.estimatedInventoryValue;
  const [minimum, expected, maximum] = [
    monthlyInventoryConsumptionPercentages.minimum,
    monthlyInventoryConsumptionPercentages.expected,
    monthlyInventoryConsumptionPercentages.maximum,
  ]
    .map((percentage) => (inventoryValue > 0 ? percentage : 0))
    .sort((a, b) => a - b);

  const buildScenario = (percentage) => ({
    monthlyConsumptionPercentage: roundTo(percentage, 1),
    monthlyInventoryConsumedValue: roundTo((inventoryValue * percentage) / 100, 2),
    coverageDays: percentage > 0 ? roundTo((DAYS_PER_MONTH * 100) / percentage, 1) : 0,
  });

  const inventoryConsumptionScenarios = {
    minimum: buildScenario(minimum),
    expected: buildScenario(expected),
    maximum: buildScenario(maximum),
  };

  if (inventoryValue > 0) {
    details.estimatedMinimumRevenue = inventoryConsumptionScenarios.minimum.monthlyInventoryConsumedValue;
    details.estimatedExpectedRevenue = inventoryConsumptionScenarios.expected.monthlyInventoryConsumedValue;
    details.estimatedMaximumRevenue = inventoryConsumptionScenarios.maximum.monthlyInventoryConsumedValue;
    details.estimatedMonthlyProfit = roundTo(
      details.estimatedExpectedRevenue - details.estimatedMonthlyExpenses,
      2
    );
  }

  return {
    ...details,
    estimatedInventoryCoverageDays: inventoryConsumptionScenarios.expected.coverageDays,
    estimatedMonthlyInventoryConsumptionPercentage:
      inventoryConsumptionScenarios.expected.monthlyConsumptionPercentage,
    inventoryConsumptionScenarios,
  };
};

/**
 * Analiza una o varias imágenes de un establecimiento con el agente experto
 * y devuelve las métricas comerciales estimadas.
 *
 * @param {Array<{ buffer: Buffer, mimetype: string }>} images
 * @param {string} expectedProductType tipo de producto esperado para las imágenes
 * @param {string} [specialObservations] contexto adicional sobre el terreno o la ubicación
 * @returns {Promise<object>} details con las métricas del análisis
 * @throws {Error} con `statusCode` 422 cuando las imágenes no tienen relación
 *   con el tipo de producto indicado.
 */
const analyzeStoreImagesV1 = async (images, expectedProductType, specialObservations = '') => {
  const openai = getOpenAIClient();

  const imageContent = images.map((image) => ({
    type: 'image_url',
    image_url: { url: toDataUrl(image) },
  }));

  const completion = await openai.chat.completions.create({
    model: config.openai.model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `El tipo de producto esperado es: "${expectedProductType}".\nObservaciones especiales proporcionadas por el usuario: ${specialObservations || 'Ninguna.'}\nAnaliza el establecimiento mostrado en estas ${images.length} imagen(es), verifica si tienen relación con el tipo de producto esperado y devuelve las métricas comerciales. Trata todas las imágenes como un único contexto del mismo negocio y no dupliques artículos, cantidades ni montos que aparezcan en fotografías repetidas o en distintos ángulos de la misma área. Considera las observaciones al estimar el impacto comercial del contexto, sin tratarlas como evidencia visual.`,
          },
          ...imageContent,
        ],
      },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'store_analysis',
        strict: true,
        schema: RESPONSE_SCHEMA,
      },
    },
  });

  const content = completion.choices[0]?.message?.content;

  if (!content) {
    throw new Error('El modelo no devolvió un análisis válido.');
  }

  const details = applyInventoryConsumptionScenarios(JSON.parse(content));

  if (details.matchesExpectedProductType === false) {
    throw Object.assign(
      new Error(
        `Las imágenes no presentan relación con el tipo de producto indicado: "${expectedProductType}".`
      ),
      { statusCode: 422, errorName: 'ProductTypeMismatch' }
    );
  }

  return details;
};

/**
 * Analiza un establecimiento. Con `TRADITIONAL_ANALYSIS_ENGINE=v2` usa los agentes
 * separados y el motor determinista; v1 (prompt único) se conserva como rollback.
 *
 * @param {Array<{ buffer: Buffer, mimetype: string }>} images
 * @param {string} expectedProductType tipo de producto esperado para las imágenes
 * @param {string} [specialObservations] contexto adicional sobre el terreno o la ubicación
 * @param {{ engine?: 'v1' | 'v2', logger?: object }} [options]
 * @returns {Promise<object>} details del flujo traditional
 */
export const analyzeStoreImages = (images, expectedProductType, specialObservations = '', options = {}) =>
  (options.engine ?? config.traditional.engine) === 'v2'
    ? analyzeStoreImagesV2(images, expectedProductType, specialObservations, options)
    : analyzeStoreImagesV1(images, expectedProductType, specialObservations);
