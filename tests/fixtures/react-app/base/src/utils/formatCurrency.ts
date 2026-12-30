export function formatCurrency(amount: number, currency = 'EUR', locale = 'en-GB'): string {
  if (!Number.isFinite(amount)) {
    throw new RangeError(`Cannot format ${amount} as currency`);
  }
  const formatter = new Intl.NumberFormat(locale, { style: 'currency', currency, minimumFractionDigits: 2 });
  const rounded = Math.round(amount * 100) / 100;
  return formatter.format(rounded);
}
