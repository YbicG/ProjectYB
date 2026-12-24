import { describe, it, expect, vi, afterEach } from 'vitest';
import { safeStorage } from 'electron';
import { readVault, writeVault } from '../src/main/services/vault.service';
import { CloudSyncService } from '../src/main/services/cloud-sync.service';
import { useSecretVaultStore } from '../src/renderer/src/stores/useSecretVaultStore';
import * as crypto from 'crypto';

const secrets = [{ id: 'a', key: 'API_KEY', value: 'hunter2-très-secret' }];

function memoryStore(initial: Record<string, unknown> = {}) {
  const data = { ...initial };
  return { data, get: (k: string) => data[k], set: (k: string, v: unknown) => void (data[k] = v) };
}

afterEach(() => {
  vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true);
  delete (window as any).api;
});

describe('encrypted vault', () => {
  it('reads back what it saved, without the value or name ever reaching the file', () => {
    const store = memoryStore();
    writeVault(store, secrets);
    expect(readVault(store)).toEqual(secrets);
    const file = JSON.stringify(store.data);
    expect(file).not.toContain('hunter2');
    expect(file).not.toContain('API_KEY');
  });

  it('seals a plain text vault from an older version and keeps every entry', () => {
    const store = memoryStore({ 'vault:secrets': secrets });
    expect(readVault(store)).toEqual(secrets);
    expect(JSON.stringify(store.data)).not.toContain('hunter2');
    expect(readVault(store)).toEqual(secrets);
  });

  it('refuses to save, rather than saving plain text, when there is no keychain', () => {
    vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false);
    const store = memoryStore();
    expect(() => writeVault(store, secrets)).toThrow(/no secure key storage/);
    expect(store.data).toEqual({});
  });

  it('keeps an old plain text vault readable when there is no keychain', () => {
    vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false);
    expect(readVault(memoryStore({ 'vault:secrets': secrets }))).toEqual(secrets);
  });

  it('notices tampering', () => {
    const store = memoryStore();
    writeVault(store, secrets);
    const sealed: any = store.data['vault:secrets'];
    const bytes = Buffer.from(sealed.data, 'base64');
    bytes[0] ^= 1;
    sealed.data = bytes.toString('base64');
    expect(() => readVault(store)).toThrow();
  });

  it('will not replace a vault whose key is gone', () => {
    const store = memoryStore();
    writeVault(store, secrets);
    delete store.data['vault:key'];
    expect(() => readVault(store)).toThrow(/key is missing/);
    expect(() => writeVault(store, [])).toThrow(/key is missing/);
  });
});

describe('vault screen', () => {
  const reset = () => useSecretVaultStore.setState({ secrets: [], isLoaded: false, loadError: null });
  const item = { key: 'NEW', value: 'v', category: 'custom', environment: 'all' } as any;

  it('keeps saved secrets when one is added before the vault was opened', async () => {
    reset();
    const set = vi.fn();
    (window as any).api = { store: { get: async () => secrets, set } };
    await useSecretVaultStore.getState().addSecret(item);
    expect(set.mock.calls[0][1].map((s: any) => s.key)).toEqual(['NEW', 'API_KEY']);
  });

  it('never overwrites a vault it could not open', async () => {
    reset();
    const set = vi.fn();
    (window as any).api = { store: { get: async () => { throw new Error('locked'); }, set } };
    await expect(useSecretVaultStore.getState().addSecret(item)).rejects.toThrow('locked');
    expect(set).not.toHaveBeenCalled();
  });

  it('does not claim a failed save worked', async () => {
    reset();
    (window as any).api = { store: { get: async () => secrets, set: async () => { throw new Error('disk full'); } } };
    await expect(useSecretVaultStore.getState().addSecret(item)).rejects.toThrow('disk full');
    expect(useSecretVaultStore.getState().secrets).toEqual(secrets);
  });
});

describe('sync bundles', () => {
  const sync = new CloudSyncService();
  const payload: any = { version: '1.0.0', createdAt: 'now', data: { vaultSecrets: secrets } };

  it('uses a new salt each time and opens again', () => {
    const a = sync.encryptBundle(payload, 'pw');
    const b = sync.encryptBundle(payload, 'pw');
    expect(a.salt).not.toBe(b.salt);
    expect(sync.decryptBundle(a, 'pw')).toEqual(payload);
    expect(() => sync.decryptBundle(a, 'wrong')).toThrow();
  });

  it('still opens bundles made by older versions', () => {
    const iv = crypto.randomBytes(16);
    const c = crypto.createCipheriv('aes-256-gcm', crypto.scryptSync('pw', 'projectyb-vault-salt', 32), iv);
    const ciphertext = c.update(JSON.stringify(payload), 'utf8', 'hex') + c.final('hex');
    const old: any = { algorithm: 'aes-256-gcm', iv: iv.toString('hex'), authTag: c.getAuthTag().toString('hex'), ciphertext, createdAt: '' };
    expect(sync.decryptBundle(old, 'pw')).toEqual(payload);
  });
});
