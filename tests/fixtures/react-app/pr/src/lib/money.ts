export function formatMoney(value: number, currencyCode = 'EUR', localeName = 'en-GB'): string {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Cannot format ${value} as currency`);
  }
  const fmt = new Intl.NumberFormat(localeName, { style: 'currency', currency: currencyCode, minimumFractionDigits: 2 });
  const r = Math.round(value * 100) / 100;
  return fmt.format(r);
}

export function unusedHelper() {
  return 42;
  console.log('never');
}
