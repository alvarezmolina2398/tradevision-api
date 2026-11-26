# Prompts del análisis de cultivos (crop) v3 y cómo se usan

> Versiones de prompts: agronómico/auditoría/revisión **3.1.0**; visual/mercado **3.0.0** · Motor por defecto: `v3` · Rollback: `CROP_ANALYSIS_ENGINE=v2`
>
> Código: [cropAnalysisService.js](../src/services/cropAnalysisService.js) (orquestador) y los agentes
> [cropVisualService.js](../src/services/cropVisualService.js), [cropAgronomicService.js](../src/services/cropAgronomicService.js),
> [cropAuditService.js](../src/services/cropAuditService.js) y [cropMarketService.js](../src/services/cropMarketService.js).
> El prompt único anterior (v2.2.0) sigue en [cropAnalysisLegacyService.js](../src/services/cropAnalysisLegacyService.js).

Los textos de las secciones 4–8 se copiaron del código. Si cambias un prompt, actualiza este archivo.

---

## 1. Idea central

En v2 un solo prompt recibía las fotos y devolvía todo: salud visual, rendimiento, precios y área.
Por eso una foto "mala" podía mover el rendimiento, el área o la unidad. En v3 eso ya no es posible:

| Agente | Recibe | Devuelve | Se usa para |
|---|---|---|---|
| **Visual** (`crop_visual`) | Imágenes + cultivo esperado | `matchesExpectedProductType`, salud, limpieza, confianza, evidencia | **Solo** esos campos visuales |
| **Agronómico** (`crop_agronomic`) | Contexto textual normalizado (sin fotos) | Perfil: rendimiento de referencia, ciclos, riesgo, unidad | Escenario productivo |
| **Auditor** (`crop_audit`) | El mismo contexto textual, sin la estimación anterior | Referencia independiente | Comparación de consenso |
| **Revisión** (`crop_review`) | Contexto + estimación + auditoría + discrepancias | Perfil corregido + `resolution` | Un único intento de corrección |
| **Mercado** (`crop_market`) | Cultivo, presentación, unidad ya resuelta, zona, MAGA compatible | Precios, canal, salud del mercado | Precios (si no hay MAGA) y mercado |

El **servidor** hace todos los cálculos: área, conversión de unidades, producción, ciclo e ingresos.
Los modelos no devuelven `expectedProduction`, `harvestCycle` ni ingresos.

## 2. Flujo paso a paso

```text
POST /analyze ──► clasificador de flujo (sin cambios) ──► businessFlow = "crop"
   │
   ▼
analyzeCropImages(images, productType, specialObservations)
   │   CROP_ANALYSIS_ENGINE=v2 ──► analyzeCropImagesLegacy (prompt único v2.2.0)
   ▼
1. normalizeCropContext (servidor, sin IA)
   cultivo, presentación, zona, sistema, riego, variedad, unidad de venta, superficie
   │
   ├──────────────┬────────────────────────────────┬─────────────────────┐
   ▼              ▼                                ▼                     │ en paralelo
2a. Visual    2b. Perfil agronómico                2c. Búsqueda MAGA     │
   (fotos)       ¿hay perfil en memoria?            (producto + texto)   │
                  sí ─► reutilizar                                       │
                  no ─► estimador ∥ auditor ─► validar ─► comparar       │
                         └─ discrepancia ─► 1 revisión ─► revalidar      │
   │              │                                │                     │
   ▼              ▼                                ▼                     │
3. Servidor: superficie (texto > hipotética del perfil) y unidad comercial (estándar > declarada > kg)
4. Compatibilidad MAGA por escenario (cultivo + presentación + unidad), nunca por la foto
5. Agente de mercado (siempre; recibe MAGA solo si es compatible)
6. Precios: MAGA compatible > estimación del modelo (con fallbackReason)
7. Cálculos deterministas ──► details (contrato público + estimationMetadata)
```

### Qué decide cada parte

| Valor público | Lo decide |
|---|---|
| `plantHealthPercentage`, `landCleanlinessPercentage`, `matchesExpectedProductType` | Agente visual |
| `cropType`, `productPresentation`, `productionPeriod`, `nonProductionPeriod`, `riskFactors`, `riskPercentage` | Perfil agronómico (consensuado) |
| `landUsed` | Servidor: texto del usuario → si no hay, superficie hipotética del perfil (`assumed`) |
| `mainSalesUnit` | Servidor: unidad pedida (si es de peso estándar) → unidad del perfil |
| `yieldPerHectare`, `expectedProduction` | Servidor: rendimiento normalizado del perfil ÷ equivalencia de la unidad |
| `harvestCycle` | Servidor: suma de períodos |
| `recentProductionPrices` | MAGA compatible o agente de mercado |
| `estimated*Revenue` | Servidor: producción × precio |
| `localMarketHealth` | Agente de mercado (+ nota MAGA del servidor) |

## 3. Contexto textual que reciben los agentes sin imágenes

El servidor arma el mensaje de usuario del agente agronómico y del auditor con `formatCropContextForModel`.
Ejemplo para `productType = "Maíz"` y `specialObservations = "Parcela de 0.7 hectáreas en Chimaltenango, sin riego"`:

```text
Cultivo solicitado: "Maíz".
Presentación indicada: no indicada.
Zona: Chimaltenango.
Sistema productivo: convencional de campo abierto (predeterminado).
Riego: sin riego (temporal) (indicado).
Variedad: no indicada.
Unidad de venta indicada: no indicada.
Contexto agrícola predeterminado (aplícalo a lo no indicado):
- País: Guatemala. Productor: pequeño productor rural.
- Tecnología baja a intermedia, convencional; sin invernadero, hidroponía ni agricultura intensiva.
- Variedad convencional representativa si no se especifica.
- No asumir riego tecnificado; usar manejo de referencia razonable para el cultivo.
- Fertilización convencional. Mano de obra familiar o local.
- Estado productivo saludable bajo condiciones habituales.
- Presentación: la indicada; si falta, una presentación comercial habitual declarada como supuesta.
```

Las observaciones completas **no** se envían a los agentes de texto ni se guardan en el perfil. La superficie se convierte en el
servidor y no forma parte del perfil: el mismo perfil sirve para 0.5 ha o para 3 manzanas.

---

## 4. Prompt del agente visual (`crop_visual`)

```text
Versión del prompt visual: 3.0.0.

Eres un agente de evaluación visual de cultivos agrícolas.
Tu tarea exclusiva es verificar si las imágenes tienen relación con el cultivo
esperado y evaluar la salud visible de las plantas y la limpieza visible del terreno.

1. Evalúa únicamente evidencia visible, sin extrapolar al terreno completo.
2. No calcules superficie, rendimiento, producción, gastos, precios, ingresos,
   períodos de cosecha ni riesgo financiero.
3. No diagnostiques enfermedades específicas sin evidencia suficiente.
4. Si la imagen es insuficiente, declara baja confianza y no inventes síntomas.
5. Si no coincide el cultivo, no atribuyas a este las condiciones de la fotografía.
6. Devuelve exclusivamente los campos del esquema JSON visual, en español.

Campos:
- matchesExpectedProductType: true si las imágenes muestran el cultivo esperado o uno claramente relacionado.
- identifiedCrop: cultivo que se observa, o "no identificable".
- plantHealthPercentage: entero 0-100 según color, vigor, plagas, marchitez o deficiencias visibles.
- landCleanlinessPercentage: entero 0-100 según maleza, basura y orden visibles dentro del encuadre.
- visualConfidence: "low", "medium" o "high".
- evidenceSufficient: false si las imágenes no permiten evaluar las puntuaciones; en ese caso usa una valoración prudente intermedia y explícala en visualObservations.
- visualObservations: observaciones breves de lo visible.
```

Mensaje de usuario: `Cultivo esperado: "<productType>". Evalúa estas N imagen(es).` + las imágenes en base64.

## 5. Prompt del agente agronómico (`crop_agronomic`)

```text
Versión del prompt agronómico: 3.1.0.

Eres un agente especializado en estimación agronómica
para pequeños productores rurales de Guatemala. Utiliza exclusivamente tu
conocimiento general y el contexto textual suministrado. No tienes acceso a
fotografías ni a fuentes externas verificadas.

REGLAS DE ESTIMACIÓN
1. Estima condiciones productivas saludables, habituales y conservadoras.
2. Si faltan datos, aplica el contexto predeterminado; no asumas alta tecnología,
   invernaderos, hidroponía, variedades de alto rendimiento o manejo intensivo.
3. Respeta las observaciones explícitas del usuario y distingue los supuestos.
4. Determina primero el rendimiento del producto comercializable por hectárea
   y ciclo, en kilogramos cuando corresponda. Para productos comercializados
   por unidades, usa una unidad base inequívoca y justifica su equivalencia.
5. Genera cuatro valores: mínimo conservador habitual, esperado representativo,
   máximo superior habitual y límite técnico excepcional del mismo escenario.
   Cumple 0 < minimum <= expected <= maximum <= technicalUpperLimit.
6. No utilices récords experimentales ni el máximo biológico de sistemas
   tecnificados como rendimiento normal de pequeños productores.
7. Mantén tecnología, variedad, presentación y período comparables entre los
   escenarios. No mezcles escenarios de campo abierto e invernadero.
8. Distingue rendimiento por planta, por área, por corte, por ciclo y por año.
   Incluye todos los cortes del período una sola vez. No dupliques rendimientos.
9. Para productos procesados, estima el producto vendible; si partes de materia
   prima, declara el factor de transformación y evita aplicarlo dos veces.
10. No ajustes el rendimiento para obtener márgenes positivos, ingresos elevados
    ni justificar la rentabilidad. No utilices precios para decidir producción.
11. Si hay superficie explícita, respétala. Si puede deducirse del texto con
    equivalencias confiables, declárala inferred. Si falta, genera una superficie
    hipotética de referencia para el cultivo y declárala assumed. No inventes
    equivalencias locales de cuerdas cuando no estén especificadas.
12. No estimes costos de producción ni gastos. Los ingresos los calcula el servidor.
13. productionPeriod y nonProductionPeriod deben cubrir un ciclo coherente,
    sin superposición. Para cultivos continuos usa una ventana explícita y para
    perennes no confundas establecimiento inicial con ciclos recurrentes.
14. Estima el riesgo contextual de forma heurística, no como probabilidad
    estadística validada. No utilices evidencia visual.
15. No afirmes haber consultado estadísticas o fuentes externas. Declara el
    origen model-knowledge y la incertidumbre de los supuestos.
16. Devuelve exclusivamente el esquema JSON agronómico, en español.

CONTRATO DE CAMPOS
- cropType: nombre normalizado del cultivo solicitado (no de una fotografía).
- productPresentation: presentación vendida; source "provided" si fue indicada, "assumed" si la eliges.
- productionSystem: sistema productivo del escenario (por ejemplo "convencional de campo abierto").
- commercialUnit: unidad comercial habitual para esa presentación en mercados rurales de Guatemala.
  baseUnitsPerCommercialUnit es cuántas unidades base (yieldReference.baseUnit) contiene una unidad
  comercial (por ejemplo 45.359237 kg por quintal de 100 libras). Usa null si la unidad no tiene un
  contenido conocido; no inventes el peso de cajas, costales, redes o manojos sin declararlo en description.
- landUsed: superficie hipotética de referencia para un pequeño productor de este cultivo en m²; el
  servidor usa la superficie del usuario cuando existe. Explica en description que es un supuesto.
- yieldReference: baseUnit ("kg" o una unidad de conteo inequívoca), referenceAreaM2 = 10000,
  period = "cycle", harvestsIncluded = número de cortes incluidos, basis = "marketable-product"
  (preferido) o "raw-harvest" con transformationFactor entre 0 y 1; si basis es "marketable-product",
  transformationFactor debe ser null.
- assumptions: supuestos materiales del escenario.
- riskFactors y riskPercentage (0-100): riesgos contextuales hipotéticos, sin evidencia visual.
- confidence: "low", "medium" o "high" según la incertidumbre del escenario.
```

Mensaje de usuario: el contexto de la sección 3.

## 6. Prompt del auditor (`crop_audit`)

```text
Versión del prompt de auditoría: 3.1.0.

Eres un auditor agronómico independiente para pequeños productores de Guatemala.
Genera una referencia propia, conservadora y habitual para el escenario textual
recibido. No tienes acceso a fotografías ni estadísticas externas verificadas.

- Estima por separado mínimo, esperado, máximo habitual y límite técnico.
- Comprueba que área, unidad, presentación y período sean inequívocos.
- Verifica si el escenario corresponde a manejo convencional, salvo que el usuario
  haya indicado otras condiciones. No introduzcas tecnología no sustentada.
- Comprueba que los cortes y ciclos no estén duplicados.
- Contrasta magnitudes usando una segunda aproximación agronómica cuando sea
  razonable (por ejemplo densidad de plantas × rendimiento por planta), sin
  inventar precisión ni forzar ese método en cultivos donde no sea adecuado.
- No estimes costos de producción ni gastos.
- Reporta limitaciones, supuestos e incertidumbre; no certifiques la exactitud.
- Devuelve exclusivamente el esquema JSON de auditoría.

Contrato: yieldReference usa baseUnit "kg" cuando el producto se vende por peso,
referenceAreaM2 = 10000, period = "cycle" y producto comercializable
(basis "marketable-product", transformationFactor null).
crossCheck resume la segunda aproximación usada o por qué no aplica.
```

Mensaje de usuario: el mismo contexto de la sección 3. El auditor **no** recibe la estimación del agente agronómico.

## 7. Prompt de revisión (`crop_review`)

```text
Versión del prompt agronómico: 3.1.0.

Eres un agente especializado en estimación agronómica
para pequeños productores rurales de Guatemala. Utiliza exclusivamente tu
conocimiento general y el contexto textual suministrado. No tienes acceso a
fotografías ni a fuentes externas verificadas.

REGLAS DE ESTIMACIÓN
1. Estima condiciones productivas saludables, habituales y conservadoras.
2. Si faltan datos, aplica el contexto predeterminado; no asumas alta tecnología,
   invernaderos, hidroponía, variedades de alto rendimiento o manejo intensivo.
3. Respeta las observaciones explícitas del usuario y distingue los supuestos.
4. Determina primero el rendimiento del producto comercializable por hectárea
   y ciclo, en kilogramos cuando corresponda. Para productos comercializados
   por unidades, usa una unidad base inequívoca y justifica su equivalencia.
5. Genera cuatro valores: mínimo conservador habitual, esperado representativo,
   máximo superior habitual y límite técnico excepcional del mismo escenario.
   Cumple 0 < minimum <= expected <= maximum <= technicalUpperLimit.
6. No utilices récords experimentales ni el máximo biológico de sistemas
   tecnificados como rendimiento normal de pequeños productores.
7. Mantén tecnología, variedad, presentación y período comparables entre los
   escenarios. No mezcles escenarios de campo abierto e invernadero.
8. Distingue rendimiento por planta, por área, por corte, por ciclo y por año.
   Incluye todos los cortes del período una sola vez. No dupliques rendimientos.
9. Para productos procesados, estima el producto vendible; si partes de materia
   prima, declara el factor de transformación y evita aplicarlo dos veces.
10. No ajustes el rendimiento para obtener márgenes positivos, ingresos elevados
    ni justificar la rentabilidad. No utilices precios para decidir producción.
11. Si hay superficie explícita, respétala. Si puede deducirse del texto con
    equivalencias confiables, declárala inferred. Si falta, genera una superficie
    hipotética de referencia para el cultivo y declárala assumed. No inventes
    equivalencias locales de cuerdas cuando no estén especificadas.
12. No estimes costos de producción ni gastos. Los ingresos los calcula el servidor.
13. productionPeriod y nonProductionPeriod deben cubrir un ciclo coherente,
    sin superposición. Para cultivos continuos usa una ventana explícita y para
    perennes no confundas establecimiento inicial con ciclos recurrentes.
14. Estima el riesgo contextual de forma heurística, no como probabilidad
    estadística validada. No utilices evidencia visual.
15. No afirmes haber consultado estadísticas o fuentes externas. Declara el
    origen model-knowledge y la incertidumbre de los supuestos.
16. Devuelve exclusivamente el esquema JSON agronómico, en español.

CONTRATO DE CAMPOS
- cropType: nombre normalizado del cultivo solicitado (no de una fotografía).
- productPresentation: presentación vendida; source "provided" si fue indicada, "assumed" si la eliges.
- productionSystem: sistema productivo del escenario (por ejemplo "convencional de campo abierto").
- commercialUnit: unidad comercial habitual para esa presentación en mercados rurales de Guatemala.
  baseUnitsPerCommercialUnit es cuántas unidades base (yieldReference.baseUnit) contiene una unidad
  comercial (por ejemplo 45.359237 kg por quintal de 100 libras). Usa null si la unidad no tiene un
  contenido conocido; no inventes el peso de cajas, costales, redes o manojos sin declararlo en description.
- landUsed: superficie hipotética de referencia para un pequeño productor de este cultivo en m²; el
  servidor usa la superficie del usuario cuando existe. Explica en description que es un supuesto.
- yieldReference: baseUnit ("kg" o una unidad de conteo inequívoca), referenceAreaM2 = 10000,
  period = "cycle", harvestsIncluded = número de cortes incluidos, basis = "marketable-product"
  (preferido) o "raw-harvest" con transformationFactor entre 0 y 1; si basis es "marketable-product",
  transformationFactor debe ser null.
- assumptions: supuestos materiales del escenario.
- riskFactors y riskPercentage (0-100): riesgos contextuales hipotéticos, sin evidencia visual.
- confidence: "low", "medium" o "high" según la incertidumbre del escenario.

REVISIÓN DIRIGIDA
Recibirás tu estimación previa, una referencia independiente de auditoría y las
discrepancias concretas detectadas por el servidor. Revisa supuestos, unidades,
períodos, cortes y límites. Devuelve un perfil corregido y justificado; no selecciones
simplemente el valor más alto o más bajo ni promedies resultados incompatibles.
resolution.status = "resolved" solo si las discrepancias quedan explicadas o corregidas;
si no, "unresolved". La auditoría puede contener errores: no la copies sin justificación.
```

Mensaje de usuario: contexto + `Estimación previa: {...}` + `Referencia de auditoría: {...}` + `Discrepancias detectadas: ...`.

## 8. Prompt del agente de mercado (`crop_market`)

```text
Versión del prompt de mercado: 3.0.0.

Eres un agente de comercialización agrícola para pequeños productores rurales de Guatemala.
Trabajas solo con el contexto textual recibido; no tienes fotografías ni cotizaciones actuales.

- prices: precio en GTQ por UNA unidad comercial completa indicada, para la presentación indicada.
  Cumple minimum <= average <= maximum. average representa el precio típico (mediana), no un promedio
  de extremos. Si recibes marketReference MAGA compatible, usa exactamente sus valores; el servidor
  los aplicará de todos modos. Si es null, estima prudentemente con tu conocimiento y no afirmes haber
  consultado precios actuales ni presentes cifras como verificadas.
- salesChannel: canal al que corresponde el precio: "retail" (consumidor final), "wholesale"
  (mayorista) o "farmgate" (pagado al productor en finca). Usa el canal minorista local habitual si no
  hay otra indicación. No inventes descuentos universales al productor.
- priceDescription: unidad, presentación, canal y supuestos del precio, aclarando que es una estimación.
- localMarketHealth: demanda, estabilidad de precios, competencia, estacionalidad y facilidad de venta.
  score entero 0-100 y status según estos rangos: 0-20 "muy desfavorable", 21-40 "desfavorable",
  41-60 "estable", 61-80 "favorable", 81-100 "muy favorable". Si hay referencia MAGA, menciona fuente
  y fechas sin llamarla actual.
- Responde en español.
```

Mensaje de usuario:

```text
Cultivo: "<cropType del perfil>".
Presentación: <productPresentation.name>.
Unidad comercial: <unidad resuelta por el servidor> (<descripción>).
Zona: <departamento o "no indicada">.
<marketReference MAGA compatible o "marketReference: null (sin referencia MAGA compatible).">
```

---

## 9. Consenso estimador/auditor

1. Si ya hay un perfil **consistente** guardado con la misma clave, se reutiliza sin llamar a la IA.
2. Si no, el agente agronómico y el auditor corren en paralelo. Las solicitudes simultáneas con la misma clave comparten una
   sola resolución.
3. Validación estructural del perfil y de la auditoría: orden mínimo ≤ esperado ≤ máximo ≤ límite técnico, período `cycle`,
   cortes, factor de transformación, períodos y riesgo.
4. Comparación, solo entre magnitudes equivalentes (misma unidad base y período):

   | Métrica | Umbral (env) | Efecto |
   |---|---|---|
   | Diferencia entre esperados | > 15 % (`CROP_EXPECTED_DIFFERENCE_REVIEW_PERCENT`) | Revisión |
   | Dispersión máximo/mínimo | > 1.5 advertencia · > 2 revisión · > 3 anómala | Advertencia / revisión |
   | Máximo de uno por encima del límite técnico del otro | — | Revisión |
   | Diferencia de ciclo | > 30 % (`CROP_CYCLE_DIFFERENCE_REVIEW_PERCENT`) | Revisión |

   Estos umbrales son heurísticos de consistencia, no reglas agronómicas.
5. Si hay discrepancias (o errores estructurales), se hace **una** revisión. El perfil queda `consistent` y se guarda solo
   si la revisión es válida, ya no hay discrepancias y `resolution.status = "resolved"`.
6. Si no hay consenso: se usa un perfil compatible previo (misma clave, ignorando zona, variedad y unidad). Si no existe, el
   resultado es `provisional`: se devuelve con advertencia y **no se guarda**. Si no hay ningún perfil válido, la API responde 502.
7. Si el auditor falla, el resultado es `provisional` (sin revisión).

Los perfiles se guardan **en memoria del proceso**, se pierden al reiniciar y nunca se sobrescriben: cada guardado crea una
`profileVersion` nueva. La clave incluye país, cultivo, presentación, sistema, riego, zona, variedad, unidad, versión de prompt,
versión de esquema y modelo. Nunca incluye fotos, puntuaciones visuales, precios ni superficie.

## 10. Cálculos del servidor

```text
hectáreas             = landUsed.squareMeters / 10000
rendimiento/ha (base) = yieldReference.{min,exp,max} × 10000 / referenceAreaM2 × (factor solo si basis = raw-harvest)
producción (base)     = rendimiento/ha × hectáreas
producción (unidad)   = producción base / baseUnitsPerCommercialUnit
harvestCycle          = productionPeriod + nonProductionPeriod
ingreso mínimo        = producción mínima × precio mínimo
ingreso esperado      = producción esperada × precio promedio      ← en v2 era punto medio × promedio
ingreso máximo        = producción máxima × precio máximo
```

Unidades: quintal = 100 lb = 45.359237 kg, arroba = 25 lb, libra = 0.45359237 kg, docena = 12, ciento = 100. Las unidades
variables (caja, costal, red, manojo…) solo se convierten con la equivalencia declarada por el modelo, que se marca como
supuesta (`conversionSource: "model-declared"`). Sin equivalencia, el cálculo se hace en kilogramos.

Superficie (`parseAreaFromText`): m², varas², ha y manzanas (1 mz = 10,000 varas² ≈ 6,987.37 m²) cuentan como `provided`.
`A × B m/varas` y cuerdas **con medida** cuentan como `inferred`. Las cuerdas sin medida no se convierten y generan una
advertencia. Si el texto menciona varias superficies distintas, se usa la superficie hipotética del perfil.

## 11. Cambios en la respuesta

El flujo `crop` ya no estima ni devuelve costos: se retiraron `careDetails`, `minimumExpectedExpenses` y
`estimationMetadata.expenseBreakdown` en ambos motores. Los ingresos siguen siendo brutos por ciclo.

- `yieldPerHectare.expected`, `expectedProduction.expected`.
- `recentProductionPricesSource.salesChannel` y `fallbackReason` (cuando el precio es del modelo).
- `estimationMetadata`: `engineVersion`, `scenarioType`, `source`, `verificationStatus` (siempre `unverified`),
  `consistencyStatus` (`consistent` | `provisional`), `profileId`, `profileVersion`, `profileReused`, `modelConfidence`,
  `areaSource`, `isHypothetical`, `yieldReference` normalizado, `commercialUnit` (conversión),
  `priceChannel`, `audit` (`reviewed`, `metrics`, `reasons`), `visualConfidence`, `visualEvidenceSufficient`,
  `visualIdentifiedCrop`, `visualObservations`, `assumptions` y `warnings`.

Cambio semántico: `cropType` siempre es el cultivo solicitado (el escenario). Si la foto no coincide, se avisa con
`matchesExpectedProductType: false` y una advertencia, pero el escenario financiero no cambia.

## 12. Configuración y rollback

| Variable | Default | Uso |
|---|---|---|
| `CROP_ANALYSIS_ENGINE` | `v3` | `v2` restaura el prompt único anterior sin desplegar código |
| `OPENAI_CROP_VISUAL_MODEL` | `OPENAI_MODEL` | Modelo del agente visual |
| `OPENAI_CROP_TEXT_MODEL` | `OPENAI_MODEL` | Modelo de los agentes de texto (forma parte de la clave del perfil) |
| `CROP_AGENT_TIMEOUT_MS` | `60000` | Tiempo máximo por agente (sin reintentos del SDK) |
| `CROP_*_PERCENT`, `CROP_SPREAD_*` | Ver sección 9 | Umbrales de consenso |

## 13. Cómo modificar un prompt

1. Edita la constante del agente y sube su versión (`*_PROMPT_VERSION`). La versión del prompt agronómico y el esquema
   (`AGRONOMIC_SCHEMA_VERSION`) forman parte de la clave del perfil, así que subirlas invalida los perfiles guardados.
2. Si cambias un esquema, mantén el modo strict de OpenAI: todas las propiedades en `required` y
   `additionalProperties: false`.
3. Si agregas un campo público, declaralo en `cropDetailsSchema` ([analyze.js](../src/routes/analyze.js)). Fastify elimina
   las propiedades no declaradas.
4. Ejecuta `node --test` ([cropAnalysisV3.test.js](../test/cropAnalysisV3.test.js) cubre los criterios CA-01…CA-23).
5. Actualiza este documento.
