import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import {
  decryptSecret,
  encryptSecret,
  generatePkcePair,
  hashPassword,
  verifyPassword,
} from '../dist/crypto.js';

test('hashPassword and verifyPassword validate matching and reject wrong passwords', async () => {
  const hash = await hashPassword('CorrectHorseBattery99');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(await verifyPassword('CorrectHorseBattery99', hash), true);
  assert.equal(await verifyPassword('WrongPassword123', hash), false);
  assert.equal(await verifyPassword('anything', 'invalid-format'), false);
});

test('encryptSecret and decryptSecret roundtrip with AES-256-GCM and detect tampering', () => {
  const key = randomBytes(32);
  const cipher = encryptSecret('ya29.super-secret-oauth-token', key);
  assert.equal(decryptSecret(cipher, key), 'ya29.super-secret-oauth-token');

  const tampered = Buffer.from(cipher);
  tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
  assert.throws(() => decryptSecret(tampered, key));

  const wrongKey = randomBytes(32);
  assert.throws(() => decryptSecret(cipher, wrongKey));
});

test('generatePkcePair creates non-empty S256 verifier and challenge', () => {
  const pair = generatePkcePair();
  assert.ok(pair.verifier.length >= 43);
  assert.ok(pair.challenge.length >= 43);
  assert.notEqual(pair.verifier, pair.challenge);
});
