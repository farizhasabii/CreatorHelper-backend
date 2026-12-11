import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const SCRYPT_KEY_LEN = 64;
const AES_IV_LEN = 12;
const AES_TAG_LEN = 16;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = (await scryptAsync(password, salt, SCRYPT_KEY_LEN)) as Buffer;
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export async function verifyPassword(
  password: string,
  storedHash: string
): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;

  const saltHex = parts[1];
  const hashHex = parts[2];
  if (!saltHex || !hashHex) return false;

  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  if (salt.length === 0 || expected.length !== SCRYPT_KEY_LEN) return false;

  const actual = (await scryptAsync(password, salt, SCRYPT_KEY_LEN)) as Buffer;
  return timingSafeEqual(actual, expected);
}

export function generateRandomToken(byteLength = 32): string {
  return randomBytes(byteLength).toString('base64url');
}

export function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

export function encryptSecret(plaintext: string, key: Buffer): Buffer {
  if (key.length !== 32) {
    throw new Error('AES-256-GCM key must be exactly 32 bytes');
  }
  const iv = randomBytes(AES_IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]);
}

export function decryptSecret(payload: Buffer, key: Buffer): string {
  if (key.length !== 32) {
    throw new Error('AES-256-GCM key must be exactly 32 bytes');
  }
  if (payload.length < AES_IV_LEN + AES_TAG_LEN) {
    throw new Error('Encrypted secret payload is truncated');
  }

  const iv = payload.subarray(0, AES_IV_LEN);
  const tag = payload.subarray(AES_IV_LEN, AES_IV_LEN + AES_TAG_LEN);
  const ciphertext = payload.subarray(AES_IV_LEN + AES_TAG_LEN);

  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}
