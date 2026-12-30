import { formatDate } from './date';

it('formats', () => {
  expect(formatDate(new Date(0))).toBeTruthy();
});
