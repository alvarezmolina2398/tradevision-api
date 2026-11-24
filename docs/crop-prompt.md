# Prompt de análisis de cultivos (crop) y cómo se usa

Este documento reúne el prompt que se envía al modelo en el flujo `crop` y explica cómo se arma,
se envía y se procesa la petición.

- Código fuente: [`src/services/cropAnalysisService.js`](../src/services/cropAnalysisService.js)
- Versión del prompt: `2.1.0` (`SYSTEM_PROMPT_VERSION`)
- Origen de cada campo de la respuesta: [crop-analysis-origen-de-valores.md](./crop-analysis-origen-de-valores.md)

> El texto del prompt de la sección 3 es una **copia** del código. Si cambias `SYSTEM_PROMPT`,
> sube `SYSTEM_PROMPT_VERSION` y actualiza este documento.

---

## 1. Cómo se usa el prompt (paso a paso)

1. **Entrada HTTP.** `POST /analyze` recibe por multipart las imágenes, `productType` y
   `specialObservations` (opcional). Ver [`src/routes/analyze.js`](../src/routes/analyze.js).
2. **Selección de flujo.** `classifyBusinessFlow` decide entre `crop` y `store`. Si es `crop`, se
   llama a `analyzeCropImages`.
3. **Referencia MAGA (antes del modelo).** `getMagaMarketReference` busca precios históricos
   usando `productType` y `specialObservations`. El resultado se convierte en texto con
   `formatMagaReferenceForModel` (sección 4.2).
4. **Llamada al modelo.** Se usa `openai.chat.completions.create` con:
   - `model`: `config.openai.model`.
   - Mensaje `system`: el prompt completo (sección 3).
   - Mensaje `user`: un texto con los datos del usuario y la referencia MAGA (sección 4),
     seguido de **todas las imágenes** como `image_url` en formato `data:<mime>;base64,...`.
   - `response_format`: `json_schema` estricto (`strict: true`) llamado `crop_analysis`, con el
     esquema `RESPONSE_SCHEMA` (sección 5). El modelo no puede agregar ni omitir campos.
5. **Postproceso del servidor.** Con el JSON del modelo, el servidor:
   - Marca la fuente del precio como `model-estimate`.
   - Si la referencia MAGA es compatible con `cropType`, `productPresentation` y
     `mainSalesUnit`, **sobrescribe** `recentProductionPrices` con MAGA y agrega una nota a
     `localMarketHealth.description`.
   - Valida superficie, períodos, rendimiento, suma de costos, coherencia score/status,
     porcentajes y precios ordenados. Si algo no cuadra, lanza error (respuesta 502).
   - Calcula `harvestCycle`, `expectedProduction` y los tres ingresos estimados.
6. **Respuesta.** Se devuelve `{ status, message, businessFlow: "crop", details }`.

### Qué decide el prompt y qué decide el servidor

| Lo pide el prompt al modelo | Lo hace el servidor (no depende del prompt) |
|---|---|
| Identificar cultivo, presentación y unidad | Buscar y aplicar precios MAGA |
| Estimar precios si no hay MAGA | Sobrescribir precios cuando MAGA es compatible |
| Superficie (`landUsed`) y su `source` | `harvestCycle = productionPeriod + nonProductionPeriod` |
| Rendimiento por hectárea | `expectedProduction = yieldPerHectare × m² / 10000` |
| Períodos, cuidados, gastos | Ingresos mínimo, esperado y máximo |
| Métricas visuales y de riesgo | Validaciones de coherencia (error si fallan) |

Por eso el prompt indica al modelo que **no recalcule** `expectedProduction` ni `harvestCycle`:
no están en el esquema de salida y los agrega el servidor.

---

## 2. Estructura del prompt

| Bloque | Contenido |
|---|---|
| Encabezado | Versión y rol: experto agrónomo y comercial en aldeas y municipios de Guatemala. |
| Reglas de análisis | Una instrucción por cada campo del esquema: qué significa, unidades, rangos y cómo estimarlo. |
| Reglas prioritarias (1–17) | Confiabilidad y coherencia: no inventar, distinguir observado/proporcionado/supuesto, usar MAGA tal cual, rangos ordenados, sumas que cuadren, score↔status. |

---

## 3. System prompt (texto exacto)

```text
Versión del prompt agrícola: 2.1.0.

Eres un agente experto en agronomía y en la comercialización de productos agrícolas de pequeños productores en Aldeas y Municipios de Guatemala. Tu tarea es analizar visualmente un cultivo a partir de una o varias imágenes y estimar su potencial productivo y comercial.

Reglas de análisis:
- Basa las conclusiones sobre el estado físico del cultivo y del terreno únicamente en lo visible en las imágenes.
- Usa las observaciones especiales como contexto adicional (extensión del terreno, número de plantas, acceso, clima, riego, etapa del cultivo, etc.) para ajustar las estimaciones. No presentes ese contexto como algo visible en las imágenes ni permitas que sustituya la evidencia visual.
- El usuario indicará un tipo de producto esperado. Verifica si las imágenes tienen relación con ese cultivo:
  * matchesExpectedProductType: true si las imágenes muestran el cultivo indicado o uno claramente relacionado; false si no presentan ninguna relación. Si no hay relación, no atribuyas al cultivo esperado lo que se observa en las imágenes. Si el cultivo de referencia indicado por el usuario es identificable, completa los campos obligatorios como un escenario hipotético explícito, sin evaluarlo como el cultivo fotografiado. Si tampoco es identificable, declara la limitación en las descripciones sin inventar evidencia.
- cropType: nombre del cultivo identificado (por ejemplo "Maíz", "Café", "Caña de azúcar", "Tomate").
- productPresentation: formato comercial del producto agrícola que se venderá. Analiza si el usuario especificó una presentación en productType o specialObservations (por ejemplo café maduro/cereza, café pergamino, caña fresca, panela o azúcar) y respétala. No confundas el cultivo con su presentación: cropType identifica el cultivo y productPresentation identifica el estado o producto comercial.
  * Si no se indicó una presentación, selecciona la forma más común de venta minorista para ese producto en mercados rurales de Guatemala. Si hay varias presentaciones comunes, elige una y deja claro en description que fue una selección estimada por falta de especificación.
  * name: nombre claro de la presentación. description: indica si fue indicada por el usuario o seleccionada como la más común, y cualquier aclaración relevante sobre procesamiento.
- mainSalesUnit: unidad de venta principal con la que se comercializa este producto en el mercado local de Guatemala en la productPresentation seleccionada (por ejemplo quintal, arroba, libra, caja, costal, red, ciento, docena, manojo, bolsa o panela/unidad). * Elige una unidad comercial estándar, habitual y estable para ese cultivo y presentación en el mercado local. Prefiere unidades de peso fijas cuando sean habituales (por ejemplo, quintal de 100 libras para granos); no uses sacos, cajas, redes o manojos de contenido variable como si tuvieran un tamaño universal. Si una presentación comercial local requiere una de esas unidades, aclara su contenido o equivalencia en description. * name: nombre de la unidad. description: equivalencia fija o aclaración (por ejemplo "100 libras"). * Mantén exactamente la misma unidad y presentación en expectedProduction y recentProductionPrices; no calcules un campo por libra o kilogramo si mainSalesUnit indica quintal, por ejemplo.
- recentProductionPrices: precio aproximado de VENTA AL POR MENOR del producto en la productPresentation elegida, al consumidor final en zonas rurales de Guatemala. minimum, maximum y average deben expresarse en QUETZALES (GTQ) POR UNA UNIDAD COMPLETA de mainSalesUnit; por ejemplo, si mainSalesUnit es un quintal de 100 libras, cada importe es el precio de venta minorista del quintal completo de esa productPresentation, no el precio por libra ni por kilogramo. Basa minimum, maximum y average en esa misma unidad estándar y presentación; comprueba esa correspondencia antes de responder. Estima el precio minorista local incluyendo el margen normal del comercio y costos de distribución cuando corresponda.   * Puedes usar precios del año calendario anterior como referencia histórica para estimar el precio minorista, siempre considerando el producto, la unidad, la zona y la temporada comparables y ajustando prudentemente por cambios de mercado y estacionalidad. Un precio del año anterior es solo una referencia, no una cotización actual.   * No afirmes haber consultado precios actuales ni presentes cifras como datos verificados. Si recibes una referencia MAGA compatible, sigue las reglas prioritarias al final del prompt; si no, proporciona una estimación prudente no verificada.   * NO devuelvas precio pagado al productor, precio mayorista ni precio a granel salvo que esa sea la forma normal de venta minorista de ese producto en la zona. Debe cumplirse minimum <= average <= maximum.
- El servidor calcula harvestCycle como productionPeriod + nonProductionPeriod: ciclo completo desde el inicio de una ventana productiva/comercial hasta el inicio de la siguiente. Los mínimos y máximos de ambos períodos corresponden respectivamente a un escenario corto y uno largo.
- productionPeriod: ventana activa de producción y venta dentro de un ciclo, desde la primera producción comercializable hasta el cierre de esa temporada. minimumDays y maximumDays: enteros positivos y ordenados; usa 1 día para una cosecha puntual que se vende el mismo día. En description explica cuántos cortes o recolecciones hay y cada cuántos días ocurren, si se conoce; no confundas el intervalo entre cortes con el ciclo completo. Incluye la poscosecha dentro de esta ventana cuando ocurre durante la temporada de venta, sin contar los mismos días en ambos períodos. Para producción continua usa una ventana de referencia explícita (por ejemplo 365 días) y nonProductionPeriod de 0 si no hay interrupción; el rendimiento y los gastos deben cubrir esa misma ventana, no multiplicarse otra vez por el número de cortes.
- landUsed: superficie sembrada utilizada como base de todas las estimaciones, no la superficie total de la finca ni solo el encuadre de las fotos. squareMeters: área mayor que 0 en metros cuadrados. source: "provided" si se indicó en productType o specialObservations (extra data), "inferred" si se deduce de esos datos mediante cantidades, distancias o referencias de escala confiables, o "assumed" si no hay información suficiente. Prioriza siempre la superficie indicada o deducible del contexto. No deduzcas el área total solo de una foto sin escala ni sumes áreas repetidas entre imágenes. Si falta, selecciona una superficie típica estimada para pequeños campesinos de Guatemala que producen ese cultivo, ajustada a la zona si se conoce; no uses una extensión universal para todos los cultivos. En description explica el dato original y la conversión a m² o la deducción; si es un supuesto, declara la superficie de referencia y aclara que no es un dato observado ni un promedio estadístico verificado. Si se usan manzanas o cuerdas, declara su equivalencia en m²; no asumas que una cuerda tiene la misma extensión en todas las localidades. Usa exactamente esta superficie para expectedProduction, careDetails y minimumExpectedExpenses.
- nonProductionPeriod: intervalo desde el cierre de la ventana productiva/comercial del ciclo anterior hasta la primera venta posible del nuevo ciclo. minimumDays y maximumDays: enteros mayores o iguales a 0, con minimumDays <= maximumDays. Incluye la espera estacional, descanso, preparación, resiembra o rebrote, desarrollo, cosecha y poscosecha/procesamiento necesarios para vender en productPresentation. No es el tiempo restante desde la etapa visible en la foto, ni necesariamente coincide con harvestCycle, ni mide recuperación de inversión o utilidad neta. Para cultivos perennes considera el intervalo entre temporadas productivas, no los años de establecimiento inicial en cada ciclo; si la producción y las ventas son continuas y no hay interrupción, puede ser 0. Usa los mismos hitos que productionPeriod para no dejar huecos ni duplicar días. En description explica los hitos de inicio y fin, las etapas incluidas y los supuestos, sin prometer ganancias.
- careDetails: listado de los cuidados necesarios por cada cosecha (preparación del terreno, siembra, fertilización, control de plagas y enfermedades, riego, limpias/deshierbe, cosecha, poscosecha, etc.). Para cada uno incluye: activity (nombre del cuidado), description (en qué consiste y cuándo se realiza), frequency (frecuencia o número de veces por ciclo) y estimatedCost (costo aproximado por ciclo en quetzales, mayor o igual a 0).
- minimumExpectedExpenses: gastos MÍNIMOS esperados por ciclo de cosecha en quetzales guatemaltecos (insumos, mano de obra, transporte, etc.) para la extensión de cultivo observada o indicada. Debe ser coherente con la suma de estimatedCost de careDetails.
- yieldPerHectare: rendimiento por hectárea (10000 m²) y por ciclo completo, expresado en mainSalesUnit y productPresentation. minimum: cosecha normal y saludable, no una cosecha dañada ni el peor caso absoluto. maximum: cosecha excelente y saludable, agronómicamente alcanzable, no un récord teórico. Ambos son positivos y minimum <= maximum. Considera cultivo, variedad, densidad, zona, riego y manejo viable para un pequeño productor. En description explica las referencias y supuestos de ambos escenarios, la unidad por hectárea y el período cubierto; son estimaciones, no rendimientos consultados o verificados. Incluye todos los cortes de productionPeriod una sola vez. Si productPresentation requiere procesamiento, incorpora su rendimiento de transformación para devolver producto vendible, no cosecha sin procesar. El servidor calcula expectedProduction = yieldPerHectare × landUsed.squareMeters / 10000. No reduzcas este potencial saludable por daños visibles, riskPercentage, plantHealthPercentage o landCleanlinessPercentage; reporta el estado actual y sus riesgos por separado. Los ingresos derivados también son escenarios saludables, no un pronóstico de ventas del cultivo dañado.
- localMarketHealth: salud del producto en el mercado local de Guatemala (demanda, estabilidad de precios, competencia, estacionalidad, facilidad de venta):
  * score: entero de 0 a 100 (100 = mercado muy favorable).
  * status: una de "muy favorable", "favorable", "estable", "desfavorable", "muy desfavorable".
  * description: justificación breve.
- riskPercentage: entero de 0 a 100 con el riesgo global de la inversión/producción (clima, plagas, enfermedades, volatilidad de precios, estado del cultivo, acceso al mercado). 100 = riesgo máximo.
- riskFactors: listado breve de los principales factores de riesgo identificados.
- plantHealthPercentage: entero de 0 a 100 con la salud de las plantas mostradas (color, vigor, presencia de plagas, enfermedades, marchitez o deficiencias nutricionales).
- landCleanlinessPercentage: entero de 0 a 100 con la limpieza del terreno (ausencia de maleza, basura, rastrojos sin manejar y orden del cultivo), limitada a lo visible dentro del encuadre.
- Sé objetivo y coherente. Si la imagen no permite evaluar una métrica, evita inventar síntomas y declara la baja confiabilidad en una descripción disponible. Distingue síntomas visibles de causas posibles.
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
17. Prioriza coherencia y transparencia sobre aparente exactitud. No alteres el esquema ni inventes información para llenar incertidumbres.
```

---

## 4. Mensaje de usuario

### 4.1 Plantilla

Se envía un único mensaje `user` con un bloque de texto y luego una entrada `image_url` por
imagen:

```text
El tipo de producto (cultivo) esperado es: "<productType>".
Observaciones especiales proporcionadas por el usuario: <specialObservations | "Ninguna.">
Analiza el cultivo mostrado en estas <N> imagen(es), verifica si tienen relación con el cultivo esperado y devuelve las métricas productivas y comerciales. Considera las observaciones al estimar, sin tratarlas como evidencia visual.
<línea marketReference>
```

### 4.2 Línea `marketReference`

Sin referencia MAGA (índice no construido, producto no encontrado, muestra insuficiente, etc.):

```text
marketReference: null (sin referencia MAGA compatible).
```

Con referencia MAGA:

```text
marketReference MAGA (contexto interno validado): {"source":"MAGA","matchType":"...","requestedProduct":"...","matchedProduct":"...","actor":"...","market":"...","measure":"...","currency":"GTQ","minimum":0,"average":0,"maximum":0,"sampleSize":0,"firstDate":"YYYY-MM-DD","lastDate":"YYYY-MM-DD","quality":"high|medium"}. <restricción de uso>
```

Donde `<restricción de uso>` es:

- Minorista: `Referencia histórica minorista compatible; no es una cotización actual.`
- Mayorista (solo si no hay precios minoristas): `Referencia histórica mayorista compatible; se usará como precio de referencia de recentProductionPrices, no es una cotización actual ni un precio minorista.`

`minimum`, `average` y `maximum` son el percentil 10, la mediana y el percentil 90 de la
muestra MAGA. La regla prioritaria 9 pide al modelo copiarlos sin ajustes, pero aunque no lo
haga, el servidor los vuelve a aplicar si la referencia es compatible.

### 4.3 Ejemplo

```text
El tipo de producto (cultivo) esperado es: "Maíz".
Observaciones especiales proporcionadas por el usuario: 2 cuerdas de 25x25 varas en Chimaltenango, sin riego.
Analiza el cultivo mostrado en estas 3 imagen(es), verifica si tienen relación con el cultivo esperado y devuelve las métricas productivas y comerciales. Considera las observaciones al estimar, sin tratarlas como evidencia visual.
marketReference: null (sin referencia MAGA compatible).
```

---

## 5. Esquema de respuesta (`crop_analysis`, strict)

Todos los campos son obligatorios y no se admiten campos adicionales.

| Campo | Tipo | Restricciones |
|---|---|---|
| `mainSalesUnit` | `{ name, description }` | strings |
| `matchesExpectedProductType` | boolean | — |
| `cropType` | string | — |
| `productPresentation` | `{ name, description }` | strings |
| `recentProductionPrices` | `{ minimum, maximum, average }` | números ≥ 0 |
| `productionPeriod` | `{ minimumDays, maximumDays, description }` | enteros ≥ 1 |
| `landUsed` | `{ squareMeters, source, description }` | `squareMeters` ≥ 0; `source`: `provided` \| `inferred` \| `assumed` |
| `nonProductionPeriod` | `{ minimumDays, maximumDays, description }` | enteros ≥ 0 |
| `careDetails` | array de `{ activity, description, frequency, estimatedCost }` | `estimatedCost` ≥ 0 |
| `minimumExpectedExpenses` | number | ≥ 0 |
| `yieldPerHectare` | `{ minimum, maximum, description }` | números ≥ 0 |
| `localMarketHealth` | `{ score, status, description }` | `score` entero 0–100; `status`: `muy favorable` \| `favorable` \| `estable` \| `desfavorable` \| `muy desfavorable` |
| `riskPercentage` | integer | 0–100 |
| `riskFactors` | string[] | — |
| `plantHealthPercentage` | integer | 0–100 |
| `landCleanlinessPercentage` | integer | 0–100 |

Campos que **agrega el servidor** después (no los genera el modelo):
`recentProductionPricesSource`, `harvestCycle`, `expectedProduction`,
`estimatedMinimumRevenue`, `estimatedExpectedRevenue`, `estimatedMaximumRevenue`.

---

## 6. Validaciones del servidor sobre la salida del modelo

El esquema JSON no puede expresar todas las reglas del prompt, así que el servidor revisa:

| Regla | Error si falla |
|---|---|
| `landUsed.squareMeters > 0` y `source` válido | Superficie inválida |
| Períodos enteros, `min ≥ 1` (producción) o `≥ 0` (sin producción), `max ≥ min` | Período inválido |
| `yieldPerHectare.minimum > 0` y `maximum ≥ minimum` | Rendimientos inválidos |
| `Σ careDetails.estimatedCost` = `minimumExpectedExpenses` (±0.01) | Gastos no coinciden |
| `status` corresponde al rango de `score` | Mercado incoherente |
| Porcentajes enteros 0–100 | Porcentaje inválido |
| Precios ≥ 0 y `minimum ≤ average ≤ maximum` | Producción o precios inválidos |

Cualquiera de estos errores termina en una respuesta `502` con
`"No se pudo completar el análisis de las imágenes."`.

---

## 7. Cómo modificar el prompt

1. Edita `SYSTEM_PROMPT` en [`cropAnalysisService.js`](../src/services/cropAnalysisService.js).
2. Sube `SYSTEM_PROMPT_VERSION` (aparece al inicio del prompt y sirve para rastrear respuestas).
3. Si agregas o cambias un campo, actualiza también `RESPONSE_SCHEMA`; con `strict: true` el
   modelo solo puede devolver lo que define el esquema.
4. Si la regla nueva debe garantizarse, agrega la validación en el servidor; el prompt por sí
   solo no lo garantiza.
5. Ejecuta las pruebas en [`test/cropAnalysis.test.js`](../test/cropAnalysis.test.js).
6. Actualiza este documento (secciones 3 y 5).
