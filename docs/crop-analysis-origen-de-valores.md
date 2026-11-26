# Análisis de cultivos (v3): de dónde sale cada valor

Este documento explica cómo se obtiene cada campo de `details` cuando `POST /analyze` resuelve el flujo `crop` con el
motor **v3** (predeterminado). Para cada campo indica si se toma de un dato real (usuario o MAGA), si lo estima un agente
de IA o si lo calcula el servidor.

Los prompts exactos y el flujo de consenso están en [crop-prompt.md](./crop-prompt.md).

> Con `CROP_ANALYSIS_ENGINE=v2` se usa el motor anterior ([cropAnalysisLegacyService.js](../src/services/cropAnalysisLegacyService.js)).
> En v2 un solo prompt con imágenes devolvía casi todos los valores, y por eso la foto podía alterar el rendimiento, el área o
> la unidad. Ese era el origen de la "pérdida" de valores que motivó v3.

---

## 1. Leyenda de orígenes

| Etiqueta | Significado |
|---|---|
| **USUARIO** | Dato tomado de `productType` o `specialObservations`, normalizado por el servidor sin IA. |
| **VISUAL** | Agente visual: lo evalúa con las imágenes. Solo alimenta campos visuales. |
| **PERFIL** | Agente agronómico (texto, sin fotos), validado y contrastado con un auditor independiente. |
| **MERCADO** | Agente de mercado (texto, sin fotos), usado cuando no hay referencia MAGA compatible. |
| **MAGA** | Índice histórico MAGA (SQLite); tiene prioridad sobre el agente de mercado. |
| **SERVIDOR** | Cálculo determinista. |

> Regla clave: ningún agente consulta datos externos. Lo que no es USUARIO, MAGA o SERVIDOR es una estimación de IA
> (`verificationStatus: "unverified"`), aunque haya pasado el consenso.

## 2. Aislamiento: qué recibe cada agente

| Agente | Fotos | Texto del usuario | Salida visual | Precios |
|---|---|---|---|---|
| Visual | ✅ | Solo el cultivo esperado | — | ❌ |
| Agronómico / auditor / revisión | ❌ | Contexto normalizado (sección 3) | ❌ | ❌ |
| Mercado | ❌ | Cultivo, presentación, unidad resuelta y zona | ❌ | Solo MAGA compatible |

Consecuencia: dos fotos distintas del mismo cultivo, con el mismo texto, dan **el mismo escenario financiero**. Solo cambian
`plantHealthPercentage`, `landCleanlinessPercentage`, `matchesExpectedProductType` y los metadatos visuales.

## 3. Contexto normalizado (USUARIO → servidor)

[cropContextService.js](../src/services/cropContextService.js) extrae del texto, sin IA:

| Dato | Cómo se obtiene | Si falta |
|---|---|---|
| Cultivo | `productType` | — (obligatorio) |
| Presentación | Marcadores: seco, fresco, maduro, pergamino… (ignora "clima seco", "temporada seca") | El perfil elige una presentación habitual (`source: "assumed"`) |
| Zona | Nombre de departamento de Guatemala | "no indicada" |
| Sistema | invernadero, macrotúnel, hidroponía, orgánico | Convencional de campo abierto (`default`) |
| Riego | sin riego/temporal, goteo, aspersión, con riego | No especificado (`default`) |
| Variedad | "variedad X" | No indicada |
| Unidad de venta | "por/en quintal, arroba, libra, kg, caja, costal, red, ciento, docena, manojo, bolsa, unidad" | La del perfil |
| Superficie | Ver sección 5 | Superficie hipotética del perfil |

## 4. Tabla campo por campo

El análisis de cultivos ya no incluye desglose de costos ni total de gastos, tanto en v3 como en v2.

| Campo | Origen | Detalle |
|---|---|---|
| `matchesExpectedProductType` | VISUAL | Solo informa; no cambia cultivo, precios ni cálculos. |
| `plantHealthPercentage`, `landCleanlinessPercentage` | VISUAL | Con evidencia insuficiente, el valor es prudente y se añade una advertencia. |
| `cropType` | PERFIL | Siempre el cultivo **solicitado**: el escenario no se reemplaza por lo que se ve en la foto. |
| `productPresentation` | USUARIO → PERFIL | La presentación indicada; si no hay, el perfil la supone. |
| `mainSalesUnit` | USUARIO / PERFIL → SERVIDOR | Primero la unidad de peso estándar pedida por el usuario, luego la unidad del perfil y, sin equivalencia conocida, kilogramo. |
| `landUsed` | USUARIO → SERVIDOR, o PERFIL | `provided`/`inferred` si sale del texto; `assumed` con la superficie de referencia del perfil. |
| `productionPeriod`, `nonProductionPeriod` | PERFIL | Validados y comparados con el auditor (> 30 % de diferencia → revisión). |
| `harvestCycle` | SERVIDOR | `productionPeriod + nonProductionPeriod`. |
| `yieldPerHectare` | PERFIL → SERVIDOR | `yieldReference` llevado a 1 ha y ciclo, a producto comercializable y a la unidad comercial. Incluye `expected`. |
| `expectedProduction` | SERVIDOR | Rendimiento por ha × hectáreas ÷ equivalencia de la unidad. |
| `recentProductionPrices` | MAGA o MERCADO | MAGA si es compatible con cultivo, presentación y unidad (no depende de la foto); si no, el agente de mercado. |
| `recentProductionPricesSource` | SERVIDOR | `maga-retail`/`maga-wholesale` con fechas, o `model-estimate` con `fallbackReason`. Incluye `salesChannel`. |
| `estimatedMinimumRevenue` | SERVIDOR | Producción mínima × precio mínimo. |
| `estimatedExpectedRevenue` | SERVIDOR | Producción **esperada** × precio promedio. En v2 era el punto medio. |
| `estimatedMaximumRevenue` | SERVIDOR | Producción máxima × precio máximo. |
| `localMarketHealth` | MERCADO (+ nota MAGA) | El servidor valida que `status` corresponda al rango de `score`. |
| `riskPercentage`, `riskFactors` | PERFIL | Riesgos del escenario. **No** reducen producción ni ingresos. |
| `estimationMetadata` | SERVIDOR | Trazabilidad completa (sección 7). |

## 5. Superficie: cuándo se toma, se infiere o se supone

| Texto del usuario | `source` | Conversión |
|---|---|---|
| `1000 m2`, `500 varas cuadradas`, `0.7 ha`, `2 manzanas` | `provided` | 1 vara = 0.835905 m · 1 mz = 10,000 varas² ≈ 6,987.37 m² · 1 ha = 10,000 m² |
| `30 x 40 metros`, `25 por 25 varas`, `3 cuerdas de 25 x 25 varas` | `inferred` | Producto de lados (× número de cuerdas) |
| `3 cuerdas` (sin medida) | `assumed` + advertencia | No se convierte: el tamaño de la cuerda varía por localidad |
| Varias superficies distintas | `assumed` + advertencia | Se usa la superficie hipotética |
| Nada | `assumed` | `landUsed.squareMeters` del perfil, marcado como hipotético |

La superficie **nunca** se deduce de las fotos y no forma parte del perfil guardado.

## 6. Cadena de cálculo de los números

```text
yieldReference (PERFIL: kg por referenceAreaM2 por ciclo)
  └─ × 10000 / referenceAreaM2  × transformationFactor (solo raw-harvest)   = kg comercializables por ha
       ├─ ÷ kg por unidad (quintal 45.359237…)                              = yieldPerHectare
       └─ × hectáreas (landUsed / 10000)                                    = producción base
            └─ ÷ kg por unidad                                              = expectedProduction
                 └─ × precio (MAGA o MERCADO)                               = estimated*Revenue
```

Ejemplo: 2,500 kg/ha × 0.7 ha = 1,750 kg = **38.58 qq**. Con un precio promedio de Q200/qq, el ingreso esperado es Q7,716.18.

Todo se calcula con precisión completa y se redondea a centavos solo al presentar.

## 7. `estimationMetadata`: cómo saber qué tan confiable es

| Campo | Lectura |
|---|---|
| `consistencyStatus` | `consistent`: el estimador y el auditor coinciden (o la revisión lo resolvió). `provisional`: sin consenso; usar con cautela. |
| `verificationStatus` | Siempre `unverified`: es conocimiento del modelo, no datos de campo. |
| `profileId`, `profileVersion`, `profileReused` | Qué perfil se usó y si salió de la memoria del proceso. |
| `areaSource`, `isHypothetical` | Si la producción corresponde a la parcela real o a una superficie de referencia. |
| `commercialUnit.conversionSource` | `server-standard` (equivalencia exacta), `model-declared` (supuesta) o `base-unit`. |
| `priceChannel` | `retail`, `wholesale` o `farmgate`: los ingresos son brutos al canal indicado. |
| `audit.metrics`, `audit.reasons`, `audit.reviewed` | Diferencias medidas con el auditor y si hubo revisión. |
| `visualConfidence`, `visualEvidenceSufficient`, `visualIdentifiedCrop`, `visualObservations` | Calidad de la evidencia visual. |
| `assumptions`, `warnings` | Supuestos del perfil y advertencias del servidor. |

## 8. Comportamientos que antes confundían y cómo quedan

| Antes (v2) | Ahora (v3) |
|---|---|
| Si la foto no coincidía, se descartaba el precio MAGA. | MAGA se decide por el escenario textual; la foto no influye. |
| La foto podía cambiar el área, el rendimiento o la unidad. | Imposible: los agentes financieros no reciben imágenes ni salida visual. |
| Unidades y conversiones las hacía el modelo. | Las hace el servidor; las variables se marcan como supuestas. |
| Ingreso esperado = punto medio de producción × promedio. | Producción esperada × precio promedio. |
| Cada análisis estimaba el rendimiento desde cero. | Se reutiliza un perfil consistente con los mismos supuestos. |
| `cropType` podía decir "escenario hipotético…". | `cropType` es el cultivo solicitado; la discrepancia visual va en `warnings`. |
