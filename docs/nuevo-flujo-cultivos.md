# Nuevo flujo de análisis de cultivos

## Propósito

El endpoint `POST /analyze` ahora admite dos tipos de análisis dentro de la misma API:

- **Flujo tradicional (`traditional`)**: comercios y microemprendimientos, como tiendas, puestos de mercado, comedores o talleres. Conserva las métricas comerciales existentes.
- **Flujo de cultivos (`crop`)**: producción agrícola, como parcelas, milpas, cafetales, hortalizas, frutales, viveros o invernaderos. Estima métricas productivas, agronómicas y de mercado.

La API selecciona automática
mente el flujo según el motivo del negocio indicado en `productType` y las imágenes recibidas. No se añade un endpoint separado.

## Datos de entrada

La solicitud mantiene el formato `multipart/form-data` y los mismos campos:

| Campo | Obligatorio | Uso |
|---|---:|---|
| `productType` | Sí | Motivo del negocio o cultivo que se desea analizar. |
| `specialObservations` | No | Contexto adicional que ayude a ajustar las estimaciones. |
| `images` | Sí | Una o varias imágenes del negocio o cultivo. |

Para el flujo de cultivos, conviene especificar en `specialObservations` datos que no siempre se pueden deducir de una fotografía, como la extensión sembrada, cantidad de plantas, disponibilidad de riego, etapa del cultivo o condiciones de acceso.

## Cómo se selecciona el flujo

Antes del análisis se ejecuta una clasificación con IA que considera `productType`, las observaciones y las imágenes:

- Se selecciona `crop` cuando el negocio consiste en **producir** cultivos o las imágenes muestran principalmente plantas cultivadas o terreno agrícola.
- Se selecciona `traditional` para otros negocios comerciales o de servicios.
- Un comercio que solo revende productos agrícolas, como una verdulería o un puesto de granos, se considera `traditional`.
- Si el motivo declarado contradice lo que muestran las imágenes, la clasificación da prioridad a las imágenes.

La respuesta exitosa indica la selección en la propiedad de nivel superior `businessFlow`. Su valor es `traditional` o `crop`; el cliente debe usarlo para interpretar la estructura de `details`.

## Qué mide el flujo de cultivos

El flujo devuelve las siguientes métricas dentro de `details`:

| Campo | Qué representa |
|---|---|
| `mainSalesUnit` | Unidad comercial estándar y habitual para el cultivo y la presentación en el mercado local, por ejemplo quintal, arroba o libra. Incluye `name` y `description` con una equivalencia fija o aclaración; evita empaques de contenido variable salvo que se especifique su contenido. Las cantidades producidas y los precios por unidad se expresan en esta medida. |
| `matchesExpectedProductType` | Indica si las imágenes tienen relación con el cultivo indicado en `productType`. Si es `false`, el análisis conserva la discrepancia y cualquier cálculo obligatorio se presenta como escenario hipotético del cultivo de referencia, no como evaluación de lo fotografiado. |
| `cropType` | Nombre del cultivo identificado, por ejemplo café, caña de azúcar o maíz. |
| `productPresentation` | Formato comercial al que se refieren los precios y la producción, por ejemplo café maduro/cereza, café pergamino, caña fresca, panela o azúcar. Si el usuario lo especifica en `productType` o `specialObservations`, se respeta; si no, se elige la presentación estimada más común en la venta minorista rural y se explica en `description`. |
| `recentProductionPrices` | Precio aproximado de venta al por menor al consumidor final en zonas rurales de Guatemala. `minimum`, `maximum` y `average` son quetzales (GTQ) por una unidad completa de `mainSalesUnit` y por la presentación indicada en `productPresentation` (por ejemplo, Q por quintal de 100 lb de café pergamino), nunca por una unidad de peso diferente. Precios del año calendario anterior pueden usarse como referencia histórica si son comparables por producto, presentación, unidad, zona y temporada; no deben presentarse como cotización actual verificada. No representa precio pagado al productor ni precio mayorista, excepto cuando esa sea la forma habitual de venta minorista del producto en la zona. |
| `harvestCycle` | Ciclo completo entre el inicio de una ventana productiva/comercial y el inicio de la siguiente. El servidor suma los mínimos y máximos correspondientes de `productionPeriod` y `nonProductionPeriod`. |
| `productionPeriod` | Tiempo activo de producción/venta: `minimumDays`, `maximumDays` (enteros positivos y ordenados) y `description`, con cantidad y frecuencia estimadas de cortes/recolecciones. Una cosecha puntual vendida el mismo día cuenta como 1 día. No es el tiempo de crecimiento previo a la cosecha. |
| `landUsed` | Superficie sembrada usada para calcular producción, cuidados y gastos. `squareMeters` es el área positiva en m²; `source` indica `provided` (indicada en `productType` o `specialObservations`), `inferred` (deducida del contexto con referencias confiables) o `assumed` (superficie típica estimada para pequeños productores de Guatemala de ese cultivo). `description` explica el origen y las conversiones. Sin datos suficientes se declara un supuesto, no un promedio estadístico verificado ni un área medida en la foto; no se usa una extensión fija para todos los cultivos. |
| `nonProductionPeriod` | Rango de días (`minimumDays` y `maximumDays`, enteros no negativos y ordenados) desde el cierre de la ventana productiva/comercial anterior hasta la primera venta posible del nuevo ciclo. Incluye espera estacional, preparación, desarrollo y procesamiento previo a esa venta, sin duplicar días de `productionPeriod`. No es el tiempo restante desde la foto ni garantiza utilidad neta. Puede ser 0 si no hay interrupción. |
| `careDetails` | Cuidados estimados por ciclo, como preparación del terreno, siembra, fertilización, control de plagas, riego, deshierbe, cosecha o poscosecha. Cada elemento incluye actividad, descripción, frecuencia y costo estimado en quetzales. |
| `minimumExpectedExpenses` | Gasto mínimo estimado por ciclo, en quetzales. Considera actividades e insumos como mano de obra, fertilizantes, transporte y control de plagas, según lo visible o lo indicado. |
| `yieldPerHectare` | Rendimiento estimado en `mainSalesUnit` de `productPresentation` por hectárea (10000 m²) y ciclo completo: `minimum` para una cosecha normal y saludable y `maximum` para una excelente y saludable; ambos positivos y ordenados. `description` explica referencias, manejo y conversiones de procesamiento. Incluye todos los cortes una sola vez; no son datos consultados/verificados ni récords teóricos. |
| `expectedProduction` | Potencial saludable calculado en el servidor: cada rendimiento de `yieldPerHectare × landUsed.squareMeters / 10000`, redondeado a dos decimales. No se reduce por daños actuales: mínimo normal saludable y máximo excelente saludable, no peor caso absoluto. |
| `estimatedMinimumRevenue` | Ingreso bruto mínimo por ciclo en GTQ: `expectedProduction.minimum × recentProductionPrices.minimum`. |
| `estimatedExpectedRevenue` | Ingreso bruto estimado por ciclo en GTQ: `((expectedProduction.minimum + expectedProduction.maximum) / 2) × recentProductionPrices.average`. El punto medio es un escenario central, no una media estadística verificada. |
| `estimatedMaximumRevenue` | Ingreso bruto máximo por ciclo en GTQ: `expectedProduction.maximum × recentProductionPrices.maximum`. |
| `localMarketHealth` | Valoración heurística del mercado local según demanda, estabilidad de precios, competencia, estacionalidad y facilidad de venta. Incluye un `score` de 0 a 100, un `status` y una justificación. Para mantenerlos coherentes, se usan estos rangos: 0-20 muy desfavorable, 21-40 desfavorable, 41-60 estable, 61-80 favorable y 81-100 muy favorable. |
| `riskPercentage` | Riesgo global estimado de 0 a 100. Un porcentaje alto significa mayor riesgo productivo o de inversión. |
| `riskFactors` | Lista breve de factores que contribuyen al riesgo, como clima, plagas, enfermedades, cambios de precio o acceso al mercado. |
| `plantHealthPercentage` | Estimación de la salud de las plantas visibles, de 0 a 100, considerando vigor, color y señales visibles de plagas, enfermedades o deficiencias. |
| `landCleanlinessPercentage` | Estimación de la limpieza del terreno, de 0 a 100, considerando maleza, basura, manejo de rastrojos y orden del cultivo. |

## Ejemplo de respuesta del flujo de cultivos

Los valores siguientes son ilustrativos; no representan datos observados de un productor real.

```json
{
  "status": true,
  "message": "análisis completado exitosamente",
  "businessFlow": "crop",
  "details": {
    "mainSalesUnit": {
      "name": "quintal",
      "description": "100 libras"
    },
    "matchesExpectedProductType": true,
    "cropType": "Maíz",
    "productPresentation": {
      "name": "Grano seco",
      "description": "Presentación común estimada para venta minorista rural al no especificarse otra."
    },
    "recentProductionPrices": {
      "minimum": 150,
      "maximum": 260,
      "average": 200
    },
    "harvestCycle": {
      "minimumDays": 140,
      "maximumDays": 200,
      "description": "Ciclo completo desde el inicio de una ventana productiva/comercial hasta el inicio de la siguiente: período en producción más período sin producción."
    },
    "productionPeriod": {
      "minimumDays": 10,
      "maximumDays": 20,
      "description": "Ventana ilustrativa de recolección y venta; una cosecha principal con recolecciones escalonadas durante 10 a 20 días."
    },
    "landUsed": {
      "squareMeters": 7000,
      "source": "assumed",
      "description": "Supuesto ilustrativo de 1 manzana, usando aproximadamente 7000 m², para calcular producción y gastos de esta parcela de maíz; no es una superficie observada ni un promedio verificado."
    },
    "nonProductionPeriod": {
      "minimumDays": 130,
      "maximumDays": 180,
      "description": "Desde el cierre de la cosecha anterior hasta vender grano seco del nuevo ciclo: preparación, siembra, desarrollo, cosecha y secado, suponiendo resiembra sin espera estacional adicional."
    },
    "careDetails": [
      {
        "activity": "Deshierbe",
        "description": "Control de maleza durante el ciclo.",
        "frequency": "2 veces por ciclo",
        "estimatedCost": 400
      }
    ],
    "minimumExpectedExpenses": 2500,
    "yieldPerHectare": {
      "minimum": 30,
      "maximum": 50,
      "description": "Ejemplo de 30 quintales de grano seco por hectárea en cosecha normal saludable y 50 en excelente saludable, por ciclo completo; supuestos ilustrativos no verificados."
    },
    "expectedProduction": {
      "minimum": 21,
      "maximum": 35
    },
    "estimatedMinimumRevenue": 3150,
    "estimatedExpectedRevenue": 5600,
    "estimatedMaximumRevenue": 9100,
    "localMarketHealth": {
      "score": 70,
      "status": "favorable",
      "description": "Ejemplo de descripción de la demanda y las condiciones del mercado."
    },
    "riskPercentage": 35,
    "riskFactors": [
      "Variación de lluvias"
    ],
    "plantHealthPercentage": 80,
    "landCleanlinessPercentage": 65
  }
}
```

Los precios y gastos del ejemplo están en quetzales. Cada precio de `recentProductionPrices` es por un quintal de grano seco porque esa es la presentación indicada y la unidad definida en `mainSalesUnit`; representa venta minorista rural al consumidor final, no precio pagado al productor. Los valores son ilustrativos y no cotizaciones reales.

## Interpretación y limitaciones

- Los tres ingresos se calculan en el servidor con producción y precios existentes, se redondean a dos decimales y corresponden a **un ciclo completo**, no a un mes. Suponen vender toda la producción en `mainSalesUnit` y `productPresentation` a los precios minoristas estimados; no garantizan ventas ni representan necesariamente ingresos pagados al productor.
- Son ingresos **brutos de escenarios saludables**, sin restar `minimumExpectedExpenses`. No se vuelve a multiplicar por `landUsed` ni a descontar riesgo o puntuaciones: la superficie ya se aplicó al rendimiento saludable. El estado actual y sus riesgos se informan por separado; estos montos no pronostican ventas de un cultivo dañado. Los tiempos no prorratean los ingresos.
- **Cambio de interpretación:** `expectedProduction` ahora representa potencial saludable por superficie, no producción reducida por daños observados. `harvestCycle` se calcula con las ventanas activa e inactiva, en lugar de ser una estimación independiente. No se cambian los nombres de los ingresos ni sus fórmulas.
- Los extremos temporales describen un escenario corto y uno largo coherentes. Para producción continua se declara una ventana de referencia (por ejemplo 365 días), con período inactivo 0, y rendimiento/gastos para esa misma ventana. No se multiplica la producción por los cortes de nuevo. Los días de procesamiento se asignan una sola vez según los hitos de venta.
- Superficie y rendimientos deben ser finitos y positivos, precios y costos finitos no negativos y rangos ordenados. El origen de superficie debe ser `provided`, `inferred` o `assumed`; los períodos deben ser enteros seguros y ordenados (activo positivo, inactivo no negativo). La suma de `careDetails[].estimatedCost` debe coincidir con `minimumExpectedExpenses` con tolerancia de Q0.01, y el `status` del mercado debe corresponder al `score`. Datos inconsistentes o cálculos que desbordan generan HTTP `502`.
- Son **estimaciones generadas por IA** a partir de las imágenes y el contexto enviado; no son cotizaciones, diagnósticos agronómicos ni datos de mercado consultados en tiempo real.
- El análisis puede consultar un índice local de precios históricos MAGA cuando está generado. No consulta servicios externos ni afirma que esos datos sean cotizaciones actuales. Sin coincidencia confiable, conserva la estimación prudente no verificada del modelo.
- La producción y los gastos dependen mucho del tamaño del terreno y de la cantidad de plantas. Si esos datos no se ven en las imágenes, proporcionar una estimación de área o cantidad en `specialObservations` puede mejorar el resultado.
- Si se requiere una forma concreta de venta, indícala en `productType` o `specialObservations` (por ejemplo, “café para vender maduro” o “café para vender en pergamino”). La unidad, el precio y la producción estimados corresponderán a esa presentación. Cuando la venta implique procesamiento, la cantidad producida será la del producto procesado estimado.
- Si no se indica la presentación, la API elige la que estima más común para la venta minorista rural. Esa elección es una estimación del modelo, no una validación de la preferencia del productor.
- La salud de las plantas y la limpieza del terreno se estiman solo con lo que es visible. Una imagen parcial o poco clara reduce la precisión.
- Cuando `matchesExpectedProductType` sea `false`, los campos obligatorios siguen completos solo si el cultivo de referencia indicado es identificable, pero se etiquetan como escenario hipotético; no describen el cultivo que aparece en las imágenes. Si el cultivo de referencia tampoco se identifica, las descripciones explican la limitación.
- Los precios minoristas se presentan en quetzales por la unidad principal elegida por el análisis. Para comparar resultados o calcular ingresos, primero hay que confirmar que la unidad y su equivalencia sean adecuadas para el producto y el mercado local rural.
- La clasificación requiere una llamada al modelo y el análisis del flujo seleccionado requiere otra. Por ello, una solicitud exitosa ahora implica dos llamadas al modelo.
- El prompt agrícola está versionado en `src/services/cropAnalysisService.js` (`SYSTEM_PROMPT_VERSION`). Para revertir sus instrucciones, restaura la versión anterior del prompt y actualiza esa constante; el esquema de respuesta y los cálculos determinísticos del servidor son independientes de la versión.

## Referencias históricas de precios MAGA

El archivo fuente `src/data/preciosmaga.json` se procesa fuera de las solicitudes HTTP. El proceso de indexación lo lee en streaming, conserva solo registros válidos en GTQ y crea un índice SQLite versionado en `src/data/generated/`; el puntero al índice se publica al finalizar. Ni el archivo original ni la base generada se incluyen en Git. La API no carga ni envía el archivo fuente al modelo.

Para crear o actualizar el índice, coloca el archivo fuente en la ruta anterior y ejecuta:

```powershell
pnpm build:magaprice
```

Opcionalmente, el importador acepta `--source=RUTA` y `--output-dir=RUTA`. Resume en JSON los registros procesados/válidos/descartados, los duplicados removidos, el tamaño del índice, el tiempo de importación y la memoria RSS observada. El importador requiere Node.js 22.5 o superior por el uso de `node:sqlite`; no agrega dependencias de servicios externos. La consulta en tiempo de ejecución es opcional: si `node:sqlite` no está disponible, se usa el fallback.

La búsqueda prioriza producto exacto, un alias verificado (`chile dulce`/`chile pimiento`) y coincidencia flexible por tokens. Si el nombre es genérico (por ejemplo `Tomate`, que coincide con todas las variantes que empiezan por esa palabra) o identifica varias variantes, mercados o medidas, se evalúa cada candidato y se usa el de menor precio mediano, comparando solo precios de la misma medida (`matchType: "lowest-price"`). Si una fecha tiene varios precios, se conserva el menor. Los precios nulos o no positivos se descartan al indexar; si no queda una muestra suficiente, la API usa la estimación del modelo. Productos procesados/no agrícolas, presentación distinta o unidad incompatible causan fallback. Solo se convierten unidades con equivalencia de peso fija; cajas, redes, costales y otras medidas variables no se convierten.

Si hay registros minoristas compatibles, estos reemplazan `recentProductionPrices`; si solo hay mayoristas, se usan esos precios mayoristas (sin conversión salvo unidades de peso fijo) y se indica en `localMarketHealth.description` que no son precio minorista ni cotización actual. Si no hay referencia compatible, se conserva la estimación del modelo. La respuesta incluye `details.recentProductionPricesSource`, con `type` (`maga-wholesale`, `maga-retail` o `model-estimate`), `actor`, `market`, `matchedProduct`, `measure`, `periodStart`, `pricesAsOf` (fecha del precio MAGA más reciente usado), `windowDays`, `sampleSize`, `quality` y `analyzedAt` (fecha del análisis); en `model-estimate` solo vienen `type`, `source`, `analyzedAt` y `description`.

Se usan datos de los últimos 365 días; si la muestra es insuficiente, se amplía hasta 730 días y se informa la fecha del último registro. Se requieren al menos 30 observaciones en 5 fechas distintas; datos insuficientes, fuera de 730 días o excesivamente volátiles se descartan. Los límites son percentiles 10 y 90, y `average` es la mediana, no la media aritmética. Las métricas se calculan separadamente por producto, actor, mercado y medida compatible.

Si el índice no existe, está corrupto, el archivo fuente cambió o SQLite no está disponible, el servicio registra el motivo y continúa con la estimación habitual. Después de actualizar el archivo fuente, reconstruye el índice; el backend nunca lo reconstruye durante una petición.

Al incorporar esta integración, el archivo fuente revisado contenía 598,354 registros; 371,708 tenían precio positivo válido y 241 duplicados exactos se consolidaron. Todos los registros tenían actor `Mayorista`, por lo que `recentProductionPrices` usa esos precios mayoristas históricos (identificados en `recentProductionPricesSource`) donde producto, unidad y muestra sean compatibles. En la ejecución de referencia, el índice ocupó 142,483,456 bytes y se construyó en 22.25 segundos con RSS de 199,806,976 bytes. El consumo puede variar entre máquinas y versiones de SQLite.

## Compatibilidad con el flujo tradicional

Las solicitudes clasificadas como `traditional` continúan usando el análisis comercial existente. Además de sus métricas comerciales, `details` incluye `inventoryConsumptionScenarios`, con escenarios mínimo, esperado y máximo. Para cada uno, el modelo estima el porcentaje del inventario visible que se vendería en un mes de 30 días, considerando el giro, el ticket promedio y la mezcla/cantidades visibles, calibrado para micronegocios o negocios pequeños de aldeas y municipios. La API calcula el valor de inventario consumido (`inventario × porcentaje / 100`) y los días de cobertura (`30 × 100 / porcentaje`). Si hay inventario vendible visible, esos valores consumidos sustituyen los ingresos mínimo, esperado y máximo, y la utilidad se recalcula con el ingreso esperado. `estimatedInventoryCoverageDays` y `estimatedMonthlyInventoryConsumptionPercentage` corresponden al escenario esperado. Si no hay inventario vendible visible, los escenarios valen 0 y se conserva la estimación general de ingresos del modelo. Estos ingresos solo consideran productos del inventario visible, no servicios ni mercadería no visible; son aproximaciones, no ventas observadas. Todas las imágenes se analizan como un único contexto del mismo negocio: el modelo recibe la instrucción de no contar dos veces artículos o montos repetidos entre fotografías iguales, recortes o ángulos distintos de la misma área. No hay una detección automática de archivos duplicados; es una instrucción al modelo y puede tener errores. La respuesta incorpora `businessFlow: "traditional"` en el nivel superior para identificar el flujo. El cliente debe tolerar esos campos adicionales y escoger cómo procesar `details` según `businessFlow`.
