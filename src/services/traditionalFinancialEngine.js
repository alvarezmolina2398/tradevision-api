/**
 * Motor financiero determinista del flujo tradicional v2. No llama a modelos:
 * solo recibe mercancía visible valorizada y parámetros ya validados.
 * Los importes se acumulan en centavos enteros para que los totales cuadren.
 */

export const SCENARIOS = ['minimum', 'expected', 'maximum'];
const DAYS_PER_MONTH = 30;

const toCents = (value) => Math.round(Number((value * 100).toPrecision(15)));
const fromCents = (cents) => cents / 100;
const round = (value, digits) => Math.round(Number((value * 10 ** digits).toPrecision(15))) / 10 ** digits;
const sum = (values) => values.reduce((total, value) => total + value, 0);

/**
 * @param {object} input
 * @param {Array<{ id: string, category: string, quantity: { minimum: number, expected: number, maximum: number },
 *   unitPrice: { minimum: number, expected: number, maximum: number }, unitCost: number | null }>} input.groups
 * @param {Map<string, { minimum: number, expected: number, maximum: number }> | null} input.turnover
 *   rotación mensual (%) por categoría; null si la proyección no es estimable.
 * @param {{ operatingDays: number | null, averageTicket: number | null }} input.demand
 * @param {{ variableRate: number | null, fixedMonthly: number | null }} input.expenses
 */
export const calculateTraditionalFinancials = ({ groups, turnover, demand, expenses }) => {
  const items = groups.map((group) => ({
    id: group.id,
    subtotalCents: toCents(group.quantity.expected * group.unitPrice.expected),
  }));
  const inventoryCents = {
    minimum: sum(groups.map((group) => toCents(group.quantity.minimum * group.unitPrice.minimum))),
    expected: sum(items.map((item) => item.subtotalCents)),
    maximum: sum(groups.map((group) => toCents(group.quantity.maximum * group.unitPrice.maximum))),
  };

  const result = {
    items: items.map(({ id, subtotalCents }) => ({ id, subtotal: fromCents(subtotalCents) })),
    inventory: {
      minimum: fromCents(inventoryCents.minimum),
      expected: fromCents(inventoryCents.expected),
      maximum: fromCents(inventoryCents.maximum),
    },
    scenarios: null,
  };

  const categories = [...new Set(groups.map((group) => group.category))];
  if (!turnover || !groups.length || categories.some((category) => !turnover.has(category))) {
    return result;
  }

  const valueByCategory = new Map(categories.map((category) => [
    category,
    sum(groups.filter((group) => group.category === category)
      .map((group) => items.find((item) => item.id === group.id).subtotalCents)),
  ]));
  const costsKnown = groups.every((group) => Number.isFinite(group.unitCost));
  const ticket = demand.averageTicket > 0 ? demand.averageTicket : null;
  const operatingDays = demand.operatingDays > 0 ? demand.operatingDays : null;

  result.scenarios = Object.fromEntries(SCENARIOS.map((scenario) => {
    const revenueCents = sum(categories.map((category) =>
      Math.round((valueByCategory.get(category) * turnover.get(category)[scenario]) / 100)));
    const revenueWithoutRestockCents = sum(categories.map((category) =>
      Math.round((valueByCategory.get(category) * Math.min(turnover.get(category)[scenario], 100)) / 100)));
    // Mismo volumen vendido que los ingresos: cantidad × rotación × costo unitario.
    const cogsCents = costsKnown
      ? sum(groups.map((group) => toCents(
        (group.quantity.expected * turnover.get(group.category)[scenario] / 100) * group.unitCost
      )))
      : null;
    const variableCents = Number.isFinite(expenses.variableRate)
      ? Math.round(revenueCents * expenses.variableRate)
      : null;
    const fixedCents = Number.isFinite(expenses.fixedMonthly) ? toCents(expenses.fixedMonthly) : null;
    const grossCents = cogsCents === null ? null : revenueCents - cogsCents;
    const contributionCents = grossCents === null || variableCents === null ? null : grossCents - variableCents;
    const operatingCents = contributionCents === null || fixedCents === null ? null : contributionCents - fixedCents;
    const totalExpensesCents = operatingCents === null ? null : cogsCents + variableCents + fixedCents;

    const consumptionPercent = inventoryCents.expected > 0
      ? round((100 * revenueCents) / inventoryCents.expected, 1)
      : null;
    const coverageDays = revenueCents > 0 && inventoryCents.expected > 0
      ? round((DAYS_PER_MONTH * inventoryCents.expected) / revenueCents, 1)
      : null;
    const impliedDailyTransactions = ticket && operatingDays
      ? round(fromCents(revenueCents) / ticket / operatingDays, 2)
      : null;

    return [scenario, {
      revenue: fromCents(revenueCents),
      revenueWithoutRestock: fromCents(revenueWithoutRestockCents),
      costOfGoodsSold: cogsCents === null ? null : fromCents(cogsCents),
      additionalVariableExpenses: variableCents === null ? null : fromCents(variableCents),
      fixedExpenses: fixedCents === null ? null : fromCents(fixedCents),
      totalExpenses: totalExpensesCents === null ? null : fromCents(totalExpensesCents),
      grossProfit: grossCents === null ? null : fromCents(grossCents),
      contributionProfit: contributionCents === null ? null : fromCents(contributionCents),
      operatingProfit: operatingCents === null ? null : fromCents(operatingCents),
      consumptionPercent,
      coverageDays,
      impliedDailyTransactions,
    }];
  }));

  return result;
};

/** Lista violaciones de invariantes del resultado final; vacía si es válido. */
export const findFinancialInvariantViolations = (result) => {
  const violations = [];
  const isFiniteOrNull = (value) => value === null || Number.isFinite(value);
  const { inventory, items, scenarios } = result;

  if (!SCENARIOS.every((scenario) => Number.isFinite(inventory[scenario]) && inventory[scenario] >= 0)) {
    violations.push('invalid-inventory');
  }
  if (toCents(sum(items.map((item) => item.subtotal))) !== toCents(inventory.expected)) {
    violations.push('inventory-subtotal-mismatch');
  }
  if (scenarios) {
    for (const scenario of SCENARIOS) {
      const values = Object.values(scenarios[scenario]);
      if (!values.every(isFiniteOrNull)) violations.push(`non-finite-${scenario}`);
      if (scenarios[scenario].revenue < 0) violations.push(`negative-revenue-${scenario}`);
    }
    if (!(scenarios.minimum.revenue <= scenarios.expected.revenue &&
      scenarios.expected.revenue <= scenarios.maximum.revenue)) {
      violations.push('unordered-revenue');
    }
  }
  return violations;
};
