import { formatCurrency } from './formatCurrency';

it('formats', () => {
  expect(formatCurrency(1)).toContain('1.00');
});
