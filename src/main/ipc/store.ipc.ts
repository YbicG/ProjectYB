import { ipcMain } from 'electron';
import { VAULT_KEY, readVault, writeVault } from '../services/vault.service';

let store: any = null;

async function getStore() {
  if (!store) {
    const { default: Store } = await import('electron-store');
    store = new Store();
  }
  return store;
}

export async function setupStoreIpc() {
  const s = await getStore();
  ipcMain.handle('store:get', (_, key: string, defaultValue?: any) =>
    key === VAULT_KEY ? readVault(s) ?? defaultValue : s.get(key, defaultValue)
  );
  ipcMain.handle('store:set', (_, key: string, value: any) => (key === VAULT_KEY ? writeVault(s, value) : s.set(key, value)));
  ipcMain.handle('store:delete', (_, key: string) => s.delete(key));
}

export { getStore };
