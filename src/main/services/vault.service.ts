import * as crypto from 'crypto';
import { safeStorage } from 'electron';

export const VAULT_KEY = 'vault:secrets';
const DATA_KEY = 'vault:key';

interface KeyValueStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

interface SealedVault {
  v: 1;
  algorithm: 'aes-256-gcm';
  iv: string;
  authTag: string;
  data: string;
}

const isSealed = (value: any): value is SealedVault => value?.v === 1 && typeof value.data === 'string';

/** Linux without a keyring falls back to a password that is baked into Chromium, which protects nothing. */
function keychainAvailable(): boolean {
  if (!safeStorage.isEncryptionAvailable()) return false;
  return process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text';
}

function requireKeychain() {
  if (!keychainAvailable()) throw new Error('Your system has no secure key storage, so the vault can’t be encrypted here');
}

function unwrapKey(wrapped: string): Buffer {
  requireKeychain();
  return Buffer.from(safeStorage.decryptString(Buffer.from(wrapped, 'base64')), 'base64');
}

/**
 * The vault is sealed with AES-256-GCM. Its random key is itself locked by the
 * operating system (DPAPI, Keychain or the Linux keyring), so the file is no use
 * to another account or another computer.
 */
export function writeVault(store: KeyValueStore, secrets: any[]): void {
  requireKeychain();
  const saved = store.get(DATA_KEY) as string | undefined;
  let key: Buffer;
  if (saved) {
    key = unwrapKey(saved);
  } else {
    // Never make a new key while something sealed with a lost one is still there.
    if (isSealed(store.get(VAULT_KEY))) throw new Error('The vault’s key is missing, so it can’t be changed');
    key = crypto.randomBytes(32);
    store.set(DATA_KEY, safeStorage.encryptString(key.toString('base64')).toString('base64'));
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()]);
  const sealed: SealedVault = {
    v: 1,
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64')
  };
  store.set(VAULT_KEY, sealed);
}

/** Returns undefined when nothing was ever saved, and throws when a saved vault can't be opened. */
export function readVault(store: KeyValueStore): any[] | undefined {
  const saved = store.get(VAULT_KEY);
  if (Array.isArray(saved)) {
    // Versions up to 1.1.0 stored the vault as plain text. Seal it the first time it's read.
    if (keychainAvailable()) writeVault(store, saved);
    return saved;
  }
  if (!isSealed(saved)) return undefined;
  const wrapped = store.get(DATA_KEY) as string | undefined;
  if (!wrapped) throw new Error('The vault’s key is missing, so it can’t be opened');
  const decipher = crypto.createDecipheriv('aes-256-gcm', unwrapKey(wrapped), Buffer.from(saved.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(saved.authTag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(saved.data, 'base64')), decipher.final()]).toString('utf8'));
}
