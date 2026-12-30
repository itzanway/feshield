import { describe, expect, it } from 'vitest';
import { redact, scanLineForSecrets, shannonEntropy } from '../../src/analyzers/security.js';

// Built at runtime so this file never contains a literal credential.
const fake = {
  aws: 'AKIA' + 'Z7XQ2M4N8P3R5T6V',
  github: 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
  stripe: 'sk_live_' + '51HkdjfGHEJ38dkfjeKDJFEJ',
  pem: '-----BEGIN RSA ' + 'PRIVATE KEY-----',
  dbUrl: 'postgres://admin:' + 'S3cr3tPass' + '@db.internal:5432/app',
  password: 'pass' + "word: '" + 'Hx9!vQ2#zLp7@Rk4' + "'",
};

describe('secret detection', () => {
  it.each([
    [`const key = '${fake.aws}';`, 'AWS access key ID'],
    [`token: "${fake.github}"`, 'GitHub token'],
    [`STRIPE=${fake.stripe}`, 'Stripe live key'],
    [fake.pem, 'private key'],
    [`const url = '${fake.dbUrl}';`, 'credentials in connection string'],
    [fake.password, 'hardcoded credential'],
  ])('detects %s', (line, name) => {
    expect(scanLineForSecrets(line).map((h) => h.pattern.name)).toContain(name);
  });

  it.each([
    `password: 'changeme'`,
    `apiKey: process.env.API_KEY`,
    `const password = 'xxxxxxxxxxxx';`,
    `secret: '<your-secret-here>'`,
    `password: 'aaaaaaaaaaaa'`,
    `const label = 'Password';`,
  ])('ignores placeholders and low-entropy values: %s', (line) => {
    expect(scanLineForSecrets(line)).toEqual([]);
  });

  it('never reveals more than a prefix', () => {
    expect(redact(fake.stripe)).toBe('sk_l…(32 chars)');
    expect(shannonEntropy('aaaa')).toBe(0);
  });
});
