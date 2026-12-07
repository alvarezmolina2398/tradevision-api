/**
 * Validación semántica del flujo tradicional v2. Nunca corrige valores en silencio:
 * reporta issues revisables y marca como no valorables los datos que no se pueden usar.
 */

const RANGE_KEYS = ['minimum', 'expected', 'maximum'];

export const normalizeCategory = (value) => String(value ?? '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/\s+/g, ' ')
  .trim();

const isFiniteNonNegative = (value) => Number.isFinite(value) && value >= 0;

/** Rango finito, no negativo y en el orden original (no se reordena). */
export const isValidRange = (value, { positiveExpected = false } = {}) =>
  Boolean(value) &&
  RANGE_KEYS.every((key) => isFiniteNonNegative(value[key])) &&
  value.minimum <= value.expected &&
  value.expected <= value.maximum &&
  (!positiveExpected || value.expected > 0);

const issue = (code, severity, targetType, targetId, reason, action) => ({
  code, severity, targetType, targetId, reason, action, source: 'server',
});

const deepFreeze = (value) => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

const assertUniqueIds = (items, label) => {
  const ids = items.map((item) => item.id);
  if (new Set(ids).size !== ids.length) {
    throw new Error(`El agente visual devolvió identificadores duplicados en ${label}.`);
  }
};

const isScore = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 100;

/**
 * Valida la extracción visual y bloquea el inventario monetizable.
 * Los grupos sin evidencia identificable o con cantidades inválidas quedan excluidos.
 */
export const validateVisualExtraction = (visual, uniqueImages) => {
  if (!visual || typeof visual !== 'object' || !Array.isArray(visual.inventoryGroups)) {
    throw new Error('El agente visual devolvió una extracción inválida.');
  }
  const imageIds = new Set(uniqueImages.map((image) => image.id));
  const zones = Array.isArray(visual.zones) ? visual.zones : [];
  const unquantifiable = Array.isArray(visual.unquantifiableGroups) ? visual.unquantifiableGroups : [];
  const tools = Array.isArray(visual.workTools) ? visual.workTools : [];
  assertUniqueIds(zones, 'zonas');
  assertUniqueIds([...visual.inventoryGroups, ...unquantifiable], 'grupos');
  assertUniqueIds(tools, 'herramientas');

  const zoneIds = new Set(zones.map((zone) => zone.id));
  const hasEvidence = (ids) => Array.isArray(ids) && ids.length > 0 && ids.every((id) => imageIds.has(id));
  const warnings = [];
  const excluded = [];
  const inventory = [];

  for (const group of visual.inventoryGroups) {
    let reason = null;
    if (!zoneIds.has(group.zoneId) || !hasEvidence(group.evidenceImageIds)) reason = 'missing-evidence';
    else if (!isValidRange(group.quantity)) reason = 'invalid-quantity';
    else if (group.quantity.expected === 0) reason = 'zero-quantity';

    if (reason) {
      excluded.push({ id: group.id, name: group.name, reason });
      continue;
    }
    inventory.push({
      id: group.id,
      zoneId: group.zoneId,
      name: group.name,
      category: group.category,
      categoryKey: normalizeCategory(group.category),
      presentation: group.presentation,
      saleUnit: group.saleUnit,
      quantity: { ...group.quantity },
      quantityStatus: group.quantityStatus,
      evidenceImageIds: [...group.evidenceImageIds],
      ambiguousOverlap: group.ambiguousOverlap === true,
      visiblePriceGTQ: isFiniteNonNegative(group.visiblePriceGTQ) && group.visiblePriceGTQ > 0
        ? group.visiblePriceGTQ
        : null,
      evidenceNote: group.evidenceNote,
    });
  }
  if (excluded.length) {
    warnings.push(`Se excluyeron ${excluded.length} grupo(s) sin evidencia identificable o con cantidades inválidas.`);
  }

  const validTools = tools.filter((tool) =>
    Number.isFinite(tool.quantity) && tool.quantity > 0 && hasEvidence(tool.evidenceImageIds));
  if (validTools.length !== tools.length) {
    warnings.push('Se descartaron herramientas sin evidencia identificable o con cantidad inválida.');
  }

  const rawScores = visual.visualScores ?? {};
  const visualScores = Object.fromEntries(['cleanliness', 'stocking', 'organization', 'visibility']
    .map((key) => [key, isScore(rawScores[key]) ? rawScores[key] : null]));

  return {
    inventory: deepFreeze(inventory),
    excluded,
    unquantifiable: unquantifiable.map(({ id, name, reason }) => ({ id, name, reason })),
    workTools: deepFreeze(validTools.map((tool) => ({ ...tool, evidenceImageIds: [...tool.evidenceImageIds] }))),
    visualScores,
    warnings,
  };
};

/**
 * Valida el perfil comercial contra el inventario bloqueado.
 * @returns {{ issues: object[], warnings: string[], normalized: object }}
 */
export const validateCommercialProfile = (profile, { inventory, workTools, projectionMode, alerts }) => {
  if (!profile || typeof profile !== 'object' || !Array.isArray(profile.prices)) {
    throw new Error('El agente comercial devolvió un perfil inválido.');
  }
  const issues = [];
  const warnings = [];
  const groupsById = new Map(inventory.map((group) => [group.id, group]));
  const priceEntries = new Map();

  for (const entry of profile.prices) {
    if (!groupsById.has(entry.groupId)) {
      issues.push(issue('INVALID_REFERENCE', 'high', 'price', entry.groupId,
        'El perfil comercial hace referencia a un grupo que no existe en el inventario visual.',
        'Usa únicamente los identificadores del inventario recibido; no agregues mercancía.'));
      continue;
    }
    priceEntries.set(entry.groupId, [...(priceEntries.get(entry.groupId) ?? []), entry]);
  }

  const prices = new Map();
  for (const group of inventory) {
    const entries = priceEntries.get(group.id) ?? [];
    if (entries.length !== 1) {
      issues.push(issue('INVALID_REFERENCE', 'high', 'price', group.id,
        entries.length ? 'El grupo tiene más de una referencia de precio.' : 'El grupo no tiene referencia de precio.',
        'Devuelve exactamente una referencia por grupo, o source "unavailable".'));
      prices.set(group.id, { status: entries.length ? 'invalid' : 'missing', reason: 'invalid-reference' });
      continue;
    }
    const [entry] = entries;
    if (entry.source === 'unavailable' || entry.unitPrice === null) {
      prices.set(group.id, { status: 'unavailable', reason: 'price-unavailable', rationale: entry.rationale });
      continue;
    }
    if (!isValidRange(entry.unitPrice, { positiveExpected: true })) {
      issues.push(issue('IMPLAUSIBLE_PRICE', 'high', 'price', group.id,
        'Rango de precio inválido, no positivo o desordenado.',
        'Devuelve un rango minimum <= expected <= maximum, con expected > 0.'));
      prices.set(group.id, { status: 'invalid', reason: 'invalid-price-range' });
      continue;
    }

    let source = entry.source;
    if (source === 'visible_label' && group.visiblePriceGTQ === null) {
      issues.push(issue('UNIT_MISMATCH', 'medium', 'price', group.id,
        'Se declaró una etiqueta visible que no fue extraída de las imágenes.',
        'Usa ai_knowledge salvo que exista un precio visible extraído para el grupo.'));
      source = 'ai_knowledge';
    }
    if (entry.unitPrice.minimum > 0 && entry.unitPrice.maximum > alerts.priceSpreadRatio * entry.unitPrice.minimum) {
      issues.push(issue('IMPLAUSIBLE_PRICE', 'medium', 'price', group.id,
        'La dispersión del precio supera el umbral de revisión.',
        'Revisa presentación, unidad y nivel de precio del grupo.'));
    }

    let unitCost = null;
    if (entry.costBasis === 'unit_cost') {
      if (isValidRange(entry.unitAcquisitionCost)) unitCost = entry.unitAcquisitionCost.expected;
      else {
        issues.push(issue('IMPLAUSIBLE_COST', 'high', 'cost', group.id,
          'Costo de adquisición inválido o desordenado.', 'Devuelve un rango de costo válido o costBasis "unavailable".'));
      }
    } else if (entry.costBasis === 'gross_margin') {
      const margin = entry.grossMarginRate;
      const validMargin = margin && RANGE_KEYS.every((key) => Number.isFinite(margin[key]) && margin[key] > -1 && margin[key] < 1) &&
        margin.minimum <= margin.expected && margin.expected <= margin.maximum;
      if (validMargin) unitCost = entry.unitPrice.expected * (1 - margin.expected);
      else {
        issues.push(issue('IMPLAUSIBLE_COST', 'high', 'cost', group.id,
          'Margen bruto inválido; debe expresarse como fracción menor que 1.', 'Devuelve el margen como fracción (0.25 = 25 %).'));
      }
    }
    if (unitCost !== null && unitCost > entry.unitPrice.expected) {
      issues.push(issue('IMPLAUSIBLE_COST', 'medium', 'cost', group.id,
        'El costo de adquisición supera el precio de venta esperado.',
        'Confirma unidad y presentación del costo; una pérdida solo es válida si está justificada.'));
    }

    prices.set(group.id, {
      status: 'valued', source, unitPrice: { ...entry.unitPrice }, unitCost, rationale: entry.rationale,
    });
  }

  const categoryKeys = new Set(inventory.map((group) => group.categoryKey));
  const turnover = new Map();
  const turnoverEntries = Array.isArray(profile.turnoverByCategory) ? profile.turnoverByCategory : [];
  const seen = new Set();
  for (const entry of turnoverEntries) {
    const key = normalizeCategory(entry.category);
    if (!categoryKeys.has(key)) {
      warnings.push(`Se ignoró la rotación de la categoría "${entry.category}", ausente del inventario visible.`);
      continue;
    }
    if (seen.has(key)) {
      const previous = turnover.get(key);
      const identical = previous?.status === 'valid' &&
        RANGE_KEYS.every((rangeKey) => previous.range[rangeKey] === entry.monthlyPercent?.[rangeKey]) &&
        previous.restockAssumed === (entry.restockAssumed === true);
      if (identical) continue;
      issues.push(issue('IMPLAUSIBLE_TURNOVER', 'high', 'turnover', key,
        'La categoría tiene más de una rotación.', 'Devuelve una sola rotación por categoría.'));
      turnover.set(key, { status: 'invalid' });
      continue;
    }
    seen.add(key);
    if (!isValidRange(entry.monthlyPercent)) {
      issues.push(issue('IMPLAUSIBLE_TURNOVER', 'high', 'turnover', key,
        'La rotación es inválida o sus escenarios no son monotónicos.',
        'Devuelve minimum <= expected <= maximum sin reordenar escenarios.'));
      turnover.set(key, { status: 'invalid' });
      continue;
    }
    const exceeds = entry.monthlyPercent.maximum > 100;
    if (exceeds && (projectionMode === 'single_stock' || !entry.restockAssumed)) {
      issues.push(issue('UNSUPPORTED_RESTOCK', 'high', 'turnover', key,
        projectionMode === 'single_stock'
          ? 'El modo single_stock no admite rotaciones mayores a 100 %.'
          : 'Rotación mayor a 100 % sin supuesto explícito de reposición.',
        'Limita la rotación a 100 % o justifica la reposición de la misma mercancía.'));
    }
    if (entry.monthlyPercent.expected > 0 &&
      entry.monthlyPercent.maximum > alerts.turnoverSpreadRatio * entry.monthlyPercent.expected) {
      issues.push(issue('IMPLAUSIBLE_TURNOVER', 'medium', 'turnover', key,
        'El escenario favorable supera el umbral de revisión respecto del esperado.',
        'Justifica o reduce el escenario favorable.'));
    }
    turnover.set(key, {
      status: 'valid',
      range: { ...entry.monthlyPercent },
      restockAssumed: entry.restockAssumed === true,
      rationale: entry.rationale,
    });
  }
  for (const key of categoryKeys) {
    if (!turnover.has(key)) {
      issues.push(issue('IMPLAUSIBLE_TURNOVER', 'high', 'turnover', key,
        'Falta la rotación de una categoría del inventario visible.', 'Devuelve una rotación para cada categoría.'));
      turnover.set(key, { status: 'missing' });
    }
  }

  const demandInput = profile.demandReference ?? {};
  const demand = { operatingDays: null, averageTicket: null, dailyTransactions: null };
  if (demandInput.operatingDays !== null && demandInput.operatingDays !== undefined) {
    if (Number.isSafeInteger(demandInput.operatingDays) && demandInput.operatingDays >= 1 && demandInput.operatingDays <= 30) {
      demand.operatingDays = demandInput.operatingDays;
    } else {
      issues.push(issue('DEMAND_MISMATCH', 'medium', 'demand', 'operatingDays',
        'Los días operativos deben ser un entero entre 1 y 30.', 'Corrige los días operativos o devuelve null.'));
    }
  }
  if (demandInput.averageTicketGTQ) {
    if (isValidRange(demandInput.averageTicketGTQ, { positiveExpected: true })) demand.averageTicket = { ...demandInput.averageTicketGTQ };
    else {
      issues.push(issue('DEMAND_MISMATCH', 'medium', 'demand', 'averageTicketGTQ',
        'Ticket promedio inválido o desordenado.', 'Devuelve un rango de ticket válido o null.'));
    }
  }
  if (demandInput.dailyTransactions) {
    if (isValidRange(demandInput.dailyTransactions)) demand.dailyTransactions = { ...demandInput.dailyTransactions };
    else {
      issues.push(issue('DEMAND_MISMATCH', 'medium', 'demand', 'dailyTransactions',
        'Transacciones diarias inválidas o desordenadas.', 'Devuelve un rango válido o null.'));
    }
  }

  const expensesInput = profile.expenses ?? {};
  const expenses = { variableRate: null, fixedMonthly: null, allocationBasis: expensesInput.allocationBasis };
  const rate = expensesInput.additionalVariableExpenseRate;
  if (rate !== null && rate !== undefined) {
    if (Number.isFinite(rate) && rate >= 0 && rate < 1) {
      expenses.variableRate = rate;
      if (rate > alerts.variableExpenseRate) {
        issues.push(issue('EXPENSE_ALLOCATION', 'medium', 'expenses', 'additionalVariableExpenseRate',
          'La tasa de gasto variable adicional supera el umbral de revisión.', 'Justifica o corrige la tasa.'));
      }
    } else {
      issues.push(issue('EXPENSE_ALLOCATION', 'high', 'expenses', 'additionalVariableExpenseRate',
        'La tasa de gasto variable debe ser una fracción no negativa menor que 1.', 'Corrige la tasa o devuelve null.'));
    }
  }
  const fixed = expensesInput.attributableFixedMonthlyGTQ;
  if (fixed !== null && fixed !== undefined) {
    if (expensesInput.allocationBasis !== 'defensible') {
      warnings.push('Se ignoraron gastos fijos sin una base de asignación defendible.');
    } else if (isFiniteNonNegative(fixed)) {
      expenses.fixedMonthly = fixed;
    } else {
      issues.push(issue('EXPENSE_ALLOCATION', 'high', 'expenses', 'attributableFixedMonthlyGTQ',
        'Gastos fijos atribuibles inválidos.', 'Devuelve un monto no negativo o null.'));
    }
  }

  const toolIds = new Set(workTools.map((tool) => tool.id));
  const toolPrices = new Map();
  for (const entry of Array.isArray(profile.workToolPrices) ? profile.workToolPrices : []) {
    if (!toolIds.has(entry.toolId) || toolPrices.has(entry.toolId)) continue;
    toolPrices.set(entry.toolId, entry.source === 'ai_knowledge' && isFiniteNonNegative(entry.unitPrice)
      ? entry.unitPrice
      : null);
  }

  return {
    issues,
    warnings,
    normalized: { prices, turnover, demand, expenses, toolPrices },
  };
};

/** Contrasta la demanda implícita por la rotación con la referencia independiente. */
export const crossCheckDemand = (scenarios, demand, ratio) => {
  const expected = scenarios?.expected;
  if (!expected || expected.impliedDailyTransactions === null || !demand.dailyTransactions) {
    return { status: 'unavailable', issues: [] };
  }
  const implied = expected.impliedDailyTransactions;
  const { minimum, maximum } = demand.dailyTransactions;
  if (implied > maximum * ratio || implied < minimum / ratio) {
    return {
      status: 'mismatch',
      issues: [issue('DEMAND_MISMATCH', 'medium', 'demand', 'dailyTransactions',
        `La rotación esperada implica ${implied} transacciones diarias, fuera de la referencia ${minimum}-${maximum}.`,
        'Revisa rotación, ticket o referencia de demanda; no cambies cantidades ni precios para hacerlos coincidir.')],
    };
  }
  return { status: 'consistent', issues: [] };
};
