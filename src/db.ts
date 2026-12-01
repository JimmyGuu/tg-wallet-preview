import type { StoredSeed } from './password'
import type { NetworkMode } from './protocol'

const DB_NAME = 'tg-zcash-spike'
const STORE = 'kv'
const LEGACY_DB_KEY = 'wallet-db'
const LEGACY_INCOGNITO_KEY = 'tg-zcash-incognito'

export type CatalogWallet = {
  id: string
  name: string
  createdAt: number
  shieldAddress: string
  transparentAddress: string
  incognito: boolean
}

export type WalletCatalog = {
  activeId: string | null
  wallets: CatalogWallet[]
}

function catalogKey(network: NetworkMode): string {
  return `catalog:${network}`
}

function walletKey(network: NetworkMode, id: string): string {
  return `wallet:${network}:${id}`
}

function seedKey(id: string): string {
  return `seed:${id}`
}

function emptyCatalog(): WalletCatalog {
  return { activeId: null, wallets: [] }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB failed to open'))
  })
}

function requestValue(request: IDBRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB read failed'))
  })
}

function finish(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'))
  })
}

function isCatalogWallet(value: unknown): value is CatalogWallet {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as CatalogWallet
  return (
    typeof entry.id === 'string' &&
    entry.id.length > 0 &&
    typeof entry.name === 'string' &&
    entry.name.length > 0 &&
    typeof entry.createdAt === 'number' &&
    Number.isSafeInteger(entry.createdAt) &&
    typeof entry.shieldAddress === 'string' &&
    typeof entry.transparentAddress === 'string' &&
    typeof entry.incognito === 'boolean'
  )
}

function parseCatalog(value: unknown): WalletCatalog {
  if (typeof value !== 'object' || value === null) return emptyCatalog()
  const record = value as { activeId?: unknown; wallets?: unknown }
  const wallets = Array.isArray(record.wallets) ? record.wallets.filter(isCatalogWallet) : []
  const activeId =
    typeof record.activeId === 'string' && wallets.some(wallet => wallet.id === record.activeId)
      ? record.activeId
      : (wallets[0]?.id ?? null)
  return { activeId, wallets }
}

function copyBytes(view: ArrayBufferView): ArrayBuffer {
  const copy = new Uint8Array(view.byteLength)
  copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
  return copy.buffer
}

function bytesOf(stored: unknown): ArrayBuffer | null {
  if (stored instanceof ArrayBuffer) return stored.byteLength > 0 ? copyBytes(new Uint8Array(stored)) : null
  if (ArrayBuffer.isView(stored)) return stored.byteLength > 0 ? copyBytes(stored) : null
  return null
}

function viewOf(stored: unknown): Uint8Array | null {
  const bytes = bytesOf(stored)
  return bytes ? new Uint8Array(bytes) : null
}

function isStoredSeed(value: unknown): value is StoredSeed {
  if (typeof value !== 'object' || value === null) return false
  const seed = value as StoredSeed
  return (
    typeof seed.encryptedData === 'string' &&
    seed.encryptedData.length > 0 &&
    typeof seed.salt === 'string' &&
    seed.salt.length > 0 &&
    typeof seed.iv === 'string' &&
    seed.iv.length > 0
  )
}

function isDeviceKey(key: IDBValidKey): key is string {
  return (
    typeof key === 'string' &&
    (key === LEGACY_DB_KEY ||
      key.startsWith('catalog:') ||
      key.startsWith('wallet:') ||
      key.startsWith('seed:'))
  )
}

// 只在 testnet 目录还是空的时候，把旧的单钱包字节迁成 Wallet 1。助记词从不落盘。
function takeLegacyIncognito(): boolean {
  try {
    const enabled = localStorage.getItem(LEGACY_INCOGNITO_KEY) === '1'
    localStorage.removeItem(LEGACY_INCOGNITO_KEY)
    return enabled
  } catch {
    return false
  }
}

export async function migrateLegacyWallet(): Promise<void> {
  const db = await openDb()
  try {
    const catalogValue = await requestValue(
      db.transaction(STORE, 'readonly').objectStore(STORE).get(catalogKey('testnet'))
    )
    if (parseCatalog(catalogValue).wallets.length > 0) return
    const legacy = await requestValue(
      db.transaction(STORE, 'readonly').objectStore(STORE).get(LEGACY_DB_KEY)
    )
    const bytes = bytesOf(legacy)
    if (!bytes) return
    const id = crypto.randomUUID()
    const catalog: WalletCatalog = {
      activeId: id,
      wallets: [
        {
          id,
          name: 'Wallet 1',
          createdAt: Date.now(),
          shieldAddress: '',
          transparentAddress: '',
          incognito: takeLegacyIncognito(),
        },
      ],
    }
    const tx = db.transaction(STORE, 'readwrite')
    const store = tx.objectStore(STORE)
    store.put(bytes, walletKey('testnet', id))
    store.put(catalog, catalogKey('testnet'))
    store.delete(LEGACY_DB_KEY)
    await finish(tx)
  } finally {
    db.close()
  }
}

export async function readCatalog(network: NetworkMode): Promise<WalletCatalog> {
  const db = await openDb()
  try {
    const stored = await requestValue(
      db.transaction(STORE, 'readonly').objectStore(STORE).get(catalogKey(network))
    )
    return parseCatalog(stored)
  } finally {
    db.close()
  }
}

export async function writeCatalog(network: NetworkMode, catalog: WalletCatalog): Promise<void> {
  const db = await openDb()
  try {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).put(catalog, catalogKey(network))
    await finish(tx)
  } finally {
    db.close()
  }
}

export async function readWalletBytes(network: NetworkMode, id: string): Promise<Uint8Array | null> {
  const db = await openDb()
  try {
    const stored = await requestValue(
      db.transaction(STORE, 'readonly').objectStore(STORE).get(walletKey(network, id))
    )
    return viewOf(stored)
  } finally {
    db.close()
  }
}

export async function writeWalletBytes(
  network: NetworkMode,
  id: string,
  bytes: ArrayBuffer
): Promise<void> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(new Uint8Array(bytes))
  const db = await openDb()
  try {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).put(copy.buffer, walletKey(network, id))
    await finish(tx)
  } finally {
    db.close()
  }
}

export async function deleteWalletBytes(network: NetworkMode, id: string): Promise<void> {
  const db = await openDb()
  try {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).delete(walletKey(network, id))
    await finish(tx)
  } finally {
    db.close()
  }
}

export async function readSeed(id: string): Promise<StoredSeed | null> {
  const db = await openDb()
  try {
    const stored = await requestValue(
      db.transaction(STORE, 'readonly').objectStore(STORE).get(seedKey(id))
    )
    return isStoredSeed(stored) ? stored : null
  } finally {
    db.close()
  }
}

export async function writeSeed(id: string, seed: StoredSeed): Promise<void> {
  const db = await openDb()
  try {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).put(seed, seedKey(id))
    await finish(tx)
  } finally {
    db.close()
  }
}

export async function deleteSeed(id: string): Promise<void> {
  const db = await openDb()
  try {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).delete(seedKey(id))
    await finish(tx)
  } finally {
    db.close()
  }
}

// 忘记密码会清掉两套网络的目录、数据库和助记词密文。密码本身不在这里。
export async function eraseAllWallets(): Promise<void> {
  const db = await openDb()
  try {
    const keys = await requestValue(db.transaction(STORE, 'readonly').objectStore(STORE).getAllKeys())
    const tx = db.transaction(STORE, 'readwrite')
    const store = tx.objectStore(STORE)
    if (Array.isArray(keys)) {
      for (const key of keys) {
        if (isDeviceKey(key)) store.delete(key)
      }
    }
    await finish(tx)
  } finally {
    db.close()
  }
}
