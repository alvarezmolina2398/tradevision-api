# Análisis de cultivos: de dónde sale cada valor

Este documento explica **cómo se obtiene cada campo** de `details` cuando `POST /analyze`
resuelve el flujo `crop`, y cuándo el valor **se toma** de un dato real (usuario o MAGA), cuándo
**lo infiere o supone el modelo**, y cuándo **lo calcula el servidor**.

Código fuente:

- [`src/routes/analyze.js`](../src/routes/analyze.js): entrada HTTP y selección de flujo.
- [`src/services/cropAnalysisService.js`](../src/services/cropAnalysisService.js): prompt,
  esquema, llamada al modelo, sobrescrituras y cálculos.
- [`src/services/magaPricesService.js`](../src/services/magaPricesService.js): búsqueda de la
  referencia de precios MAGA.
- [`src/services/magaPriceUtils.js`](../src/services/magaPriceUtils.js): normalización,
  unidades, presentaciones y percentiles.

---

## 1. Leyenda de orígenes

| Etiqueta | Significado |
|---|---|
| **USUARIO** | Dato que viene tal cual de la petición (`productType`, `specialObservations`, imágenes). |
| **MODELO-VISUAL** | El modelo lo evalúa a partir de lo que ve en las imágenes. |
| **MODELO-INFERIDO** | El modelo lo deduce del texto del usuario (cantidades, áreas, presentación…). |
| **MODELO-SUPUESTO** | El modelo lo elige por conocimiento general porque falta información. |
| **MAGA** | El servidor lo toma del índice histórico de precios MAGA (SQLite) y **sobrescribe** lo del modelo. |
| **SERVIDOR** | El servidor lo calcula de forma determinista a partir de otros campos. |

> Regla clave: el modelo **nunca** consulta datos externos. Todo lo que no es USUARIO, MAGA o
> SERVIDOR es una estimación del modelo, aunque el texto suene a dato.

---

## 2. Flujo completo (orden real de ejecución)

```mermaid
flowchart TD
  A[POST /analyze<br/>imágenes + productType + specialObservations] --> B[classifyBusinessFlow]
  B -->|crop| C[getMagaMarketReference<br/>usa productType + observations del USUARIO]
  C --> D{¿Referencia MAGA?}
  D -->|sí| E[Se envía al modelo como marketReference]
  D -->|no / error| F[marketReference: null]
  E --> G[Modelo OpenAI con JSON schema estricto]
  F --> G
  G --> H[details del modelo]
  H --> I[recentProductionPricesSource = model-estimate]
  I --> J{¿Referencia MAGA compatible<br/>con cropType, presentación y unidad del MODELO?}
  J -->|sí| K[Sobrescribe recentProductionPrices con MAGA<br/>convertido a mainSalesUnit + nota en localMarketHealth]
  J -->|no| L[Se conservan los precios del modelo]
  K --> M[Validaciones]
  L --> M
  M --> N[harvestCycle, expectedProduction, ingresos]
  N --> O[Respuesta]
```

Puntos donde más se "pierde" el rastro:

1. **La búsqueda MAGA usa el texto del usuario**, pero **la compatibilidad se decide con lo que
   respondió el modelo** (`cropType`, `productPresentation.name`, `mainSalesUnit`). Puede
   encontrarse referencia y aun así descartarse.
2. **El modelo recibe la referencia MAGA y se le pide copiarla**, pero el servidor la vuelve a
   aplicar después. El valor final de precios **siempre** lo decide el servidor (sección 4).
3. **Todo lo cuantitativo cuelga de `landUsed.squareMeters`**. Si `source` es `"assumed"`,
   producción, gastos e ingresos son hipotéticos aunque tengan decimales.

---

## 3. Entradas (USUARIO)

| Entrada | De dónde sale | Para qué se usa |
|---|---|---|
| `images` | Multipart | Evidencia visual para el modelo. |
| `productType` → `expectedProductType` | Multipart (obligatorio) | Prompt del modelo **y** búsqueda de producto MAGA. |
| `specialObservations` | Multipart (opcional) | Prompt del modelo **y** texto donde MAGA busca mercado, unidad y presentación explícitos. |

---

## 4. Precios: `recentProductionPrices` y `recentProductionPricesSource`

Es el campo con más lógica. Hay dos caminos.

### 4.1 Camino por defecto: MODELO-SUPUESTO

1. El modelo devuelve `minimum`, `average`, `maximum` en GTQ por **una unidad completa de
   `mainSalesUnit`**, precio minorista estimado.
2. El servidor siempre escribe primero:
   ```json
   { "type": "model-estimate", "source": "model", "description": "Precio estimado por el modelo; no hay referencia MAGA compatible." }
   ```
3. Si MAGA no aplica, **esos son los precios finales**.

### 4.2 Camino MAGA: se TOMA del índice

#### a) Búsqueda (antes de llamar al modelo) — `getMagaMarketReference`

| Paso | Regla | Si falla (`reason`) |
|---|---|---|
| Índice | Lee `src/data/generated/preciosmaga-index.json` → `.sqlite`. Verifica integridad y hash. | `index-not-built`, `source-changed`, `index-unavailable` |
| Producto | 1) nombre exacto normalizado; 2) alias (`chile dulce` → `chile pimiento`); 3) tokens del nombre (hasta 50 candidatos). | `empty-product`, `no-exact-or-alias-match`, `no-product-match` |
| Exclusiones | Descarta productos no agrícolas (carne, queso, harina, salsa…) y presentaciones que contradicen lo pedido (`pergamino`, `cereza`, `seco`, `fresco`, etc.). | `non-crop-product`, `incompatible-presentation` |
| Actor | Prefiere **minorista**. Si no hay ninguno, usa **mayorista** (`wholesaleContextOnly = true`). | `no-compatible-retail-or-wholesale-actor` |
| Mercado | Si el texto del usuario nombra un mercado MAGA, solo ese; si no, todos. | `no-market-match` |
| Unidad | 1) medida MAGA nombrada literalmente en el texto; 2) `quintal`/`arroba`/`libra`/`kilogramo` en el texto (convertible por peso); 3) única medida disponible; 4) si hay varias, evalúa cada una por separado. | `incompatible-measure`, `ambiguous-actor` |
| Muestra | Ventana de 365 días; si no alcanza, 730. Mínimo **30 precios** y **5 fechas**. Si una fecha tiene varios precios se conserva el menor. Se descarta si el dato más reciente tiene más de 730 días. | `insufficient-sample`, `stale-prices`, `no-current-dated-prices` |
| Estadísticos | `minimum` = **P10**, `average` = **mediana (P50)**, `maximum` = **P90**. Se descarta si `P90 / P10 > 5`. | `invalid-or-highly-volatile-sample` |
| Calidad | `high` si n ≥ 90, ≥ 30 fechas y ventana 365; si no, `medium`. | — |
| Elección final | Entre todas las referencias válidas: se queda con la **medida con más muestras** y, dentro de ella, la de **menor mediana**. | — |

> Importante: `minimum`/`maximum` de MAGA **no son el mínimo y máximo absolutos**, son
> percentiles 10 y 90. `average` **no es la media**, es la mediana.

Cuando no hay referencia, se registra un `warn` (como máximo uno por minuto por motivo) y el
modelo recibe `marketReference: null`.

#### b) Compatibilidad (después del modelo) — `isMagaReferenceCompatible`

La referencia solo se aplica si **todo** se cumple:

1. `matchesExpectedProductType === true` (lo decide el modelo).
2. El producto MAGA no es claramente no agrícola.
3. `productPresentation.name` **del modelo** no contradice el producto MAGA (marcadores de
   presentación).
4. `cropType` **del modelo** coincide con el producto pedido o con los tokens del producto MAGA.
5. La medida MAGA se puede convertir a `mainSalesUnit` **del modelo**:
   - mismo nombre normalizado → ratio 1;
   - medida MAGA sin peso que empieza por el nombre pedido (`Caja (45 - 50 lb)` vs `Caja`) → ratio 1;
   - ambas con peso conocido (quintal 100 lb, arroba 25 lb, libra, kg o peso explícito en
     `name`/`description`) → ratio = `kgPedido / kgMAGA`;
   - en otro caso → **incompatible** (por ejemplo `costal`, `red`, `manojo` sin peso).

#### c) Sobrescritura

Si es compatible:

- `recentProductionPrices` = precios MAGA × ratio, redondeados a 2 decimales. **Reemplaza lo
  que haya dicho el modelo**, incluso si el modelo ya los había copiado.
- `recentProductionPricesSource.type` = `maga-retail` o `maga-wholesale`, con `actor`, `market`,
  `matchedProduct`, `measure`, `periodStart`, `pricesAsOf`, `windowDays`, `sampleSize`,
  `quality`, `analyzedAt`.
- Se **agrega** una nota al final de `localMarketHealth.description` con mercado, fecha y n.

Si no es compatible, se mantienen los precios del modelo y la fuente `model-estimate`. La
descripción dice "no hay referencia MAGA compatible" tanto si no se encontró como si se
encontró pero se descartó; para distinguirlo revisa los logs.

---

## 5. Tabla campo por campo

| Campo | Origen | Cómo se obtiene | Validación del servidor |
|---|---|---|---|
| `matchesExpectedProductType` | MODELO-VISUAL | Compara las imágenes con `productType`. | Tipo booleano (schema). Si es `false`, MAGA nunca se aplica. |
| `cropType` | MODELO-VISUAL | Cultivo identificado en las fotos. | Solo schema. Se usa para compatibilidad MAGA. |
| `productPresentation` | USUARIO → MODELO-INFERIDO, si no MODELO-SUPUESTO | Respeta la presentación mencionada por el usuario; si no hay, elige la más común en mercados rurales. `description` debe decir cuál de los dos casos fue. | Solo schema. Se usa para compatibilidad MAGA. |
| `mainSalesUnit` | MODELO-SUPUESTO (guiado por MAGA si se le envió) | Unidad comercial estándar; si hay MAGA, se le pide preferir la `measure` MAGA. | Solo schema. Define la conversión de precios MAGA. |
| `recentProductionPrices` | MODELO-SUPUESTO **o** MAGA | Ver sección 4. | `minimum ≤ average ≤ maximum`, todos ≥ 0. |
| `recentProductionPricesSource` | SERVIDOR | Ver sección 4. | — |
| `landUsed.squareMeters` | USUARIO / MODELO-INFERIDO / MODELO-SUPUESTO | `provided` si el usuario dio el área; `inferred` si se deduce de cantidades o distancias; `assumed` si el modelo elige un área típica. | Finito y `> 0`; `source` en el enum. |
| `landUsed.source` | MODELO | Declaración del modelo de cuál caso aplica. **El servidor no lo verifica** contra el texto del usuario. | Enum. |
| `productionPeriod` | MODELO-SUPUESTO (ajustado por observaciones) | Ventana de producción y venta de un ciclo. | Enteros, `min ≥ 1`, `max ≥ min`. |
| `nonProductionPeriod` | MODELO-SUPUESTO | Desde el cierre de la temporada hasta la primera venta del siguiente ciclo. | Enteros, `min ≥ 0`, `max ≥ min`. |
| `harvestCycle` | SERVIDOR | `productionPeriod + nonProductionPeriod` (min con min, max con max). Descripción fija. | Enteros seguros. |
| `careDetails[]` | MODELO-SUPUESTO | Actividades, frecuencia y costo por ciclo para `landUsed`. | Cada `estimatedCost` finito y ≥ 0. |
| `minimumExpectedExpenses` | MODELO-SUPUESTO | Debe ser la suma de `careDetails[].estimatedCost`. | Diferencia ≤ 0.01 Q; si no coincide, **error 502**. |
| `yieldPerHectare` | MODELO-SUPUESTO | Rendimiento saludable por hectárea y ciclo, en `mainSalesUnit`. No se reduce por daños visibles. | `min > 0`, `max ≥ min`. |
| `expectedProduction` | SERVIDOR | `round2(yieldPerHectare × squareMeters / 10000)` para min y max. Sobrescribe cualquier valor del modelo. | ≥ 0 y `min ≤ max`. |
| `estimatedMinimumRevenue` | SERVIDOR | `expectedProduction.minimum × prices.minimum`. | Finito. |
| `estimatedExpectedRevenue` | SERVIDOR | `promedio(prodMin, prodMax) × prices.average`. | Finito. |
| `estimatedMaximumRevenue` | SERVIDOR | `expectedProduction.maximum × prices.maximum`. | Finito. |
| `localMarketHealth.score` | MODELO-SUPUESTO | Heurística 0–100. | Entero 0–100. |
| `localMarketHealth.status` | MODELO, validado por SERVIDOR | Debe corresponder al score: 0–20 muy desfavorable, 21–40 desfavorable, 41–60 estable, 61–80 favorable, 81–100 muy favorable. | Si no coincide, **error 502**. |
| `localMarketHealth.description` | MODELO + SERVIDOR | Texto del modelo; si se aplicó MAGA, el servidor agrega la nota de fuente. | — |
| `riskPercentage` | MODELO-VISUAL + MODELO-SUPUESTO | Combina estado visible y riesgos generales. | Entero 0–100. |
| `riskFactors` | MODELO-VISUAL + MODELO-SUPUESTO | Lista de riesgos visibles e hipotéticos. | Solo schema. |
| `plantHealthPercentage` | MODELO-VISUAL | Color, vigor y plagas visibles. | Entero 0–100. |
| `landCleanlinessPercentage` | MODELO-VISUAL | Solo lo visible dentro del encuadre. | Entero 0–100. |

---

## 6. Cadena de dependencias de los números

```text
productType + specialObservations (USUARIO)
 ├─► MAGA lookup ─► referencia (P10 / P50 / P90)
 └─► MODELO
       ├─ cropType, productPresentation, mainSalesUnit ──► ¿MAGA compatible? ──► recentProductionPrices
       ├─ landUsed.squareMeters ─┐
       ├─ yieldPerHectare ───────┴─► expectedProduction (SERVIDOR) ─┐
       │                                                            ├─► ingresos (SERVIDOR)
       │                                   recentProductionPrices ──┘
       ├─ productionPeriod + nonProductionPeriod ─► harvestCycle (SERVIDOR)
       └─ careDetails ─► minimumExpectedExpenses (debe coincidir)
```

Lectura práctica de una respuesta:

1. Mira `landUsed.source`. Si es `assumed`, toda la producción, los gastos y los ingresos son
   un escenario hipotético.
2. Mira `recentProductionPricesSource.type`. Solo `maga-retail` o `maga-wholesale` son datos
   históricos tomados de MAGA; `model-estimate` es una estimación.
3. `expectedProduction`, `harvestCycle` y los tres ingresos **siempre** son cálculos del
   servidor; si se ven raros, el problema está en sus entradas (`yieldPerHectare`,
   `landUsed`, los períodos o los precios), no en el cálculo.
4. Los porcentajes visuales (`plantHealthPercentage`, `landCleanlinessPercentage`) **no**
   afectan producción ni ingresos.

---

## 7. Comportamientos que suelen confundir

- **Ingresos de escenarios extremos combinados**: el ingreso mínimo usa producción mínima ×
  precio P10, y el máximo usa producción máxima × precio P90. No son el peor y el mejor caso
  independientes, sino los extremos combinados.
- **El producto MAGA puede ser una variante más barata**: con nombres genéricos (`Tomate`) se
  evalúan todas las variantes del catálogo y gana la de menor mediana dentro de la medida con
  más datos.
- **MAGA mayorista sustituye al minorista** cuando no existe ningún precio minorista para el
  producto. `recentProductionPricesSource.type = maga-wholesale` lo indica.
- **La unidad la elige el modelo**. Si elige una unidad sin peso conocido (`costal`, `red`,
  `manojo`) distinta de la medida MAGA, la referencia se descarta aunque exista.
- **El precio MAGA puede estar convertido**: si MAGA mide en quintal y el modelo eligió arroba,
  se aplica el ratio por kg (×0.25). `recentProductionPricesSource.measure` muestra la unidad
  de la referencia MAGA, no `mainSalesUnit`; los importes sí están expresados en `mainSalesUnit`.
- **`landUsed.source` es autodeclarado** por el modelo; el servidor solo valida que sea uno de
  los tres valores.
- **Errores 502 por coherencia**: las validaciones del servidor (superficie, períodos,
  rendimiento, suma de costos, score/status, porcentajes, precios ordenados) lanzan error en
  vez de corregir el valor.
