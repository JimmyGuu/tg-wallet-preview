import './vconsole'
import { formatZatoshiAsZec, zecTextToZatoshis } from './amount'
import {
  deleteSeed,
  deleteWalletBytes,
  eraseAllWallets,
  migrateLegacyWallet,
  readCatalog,
  readSeed,
  readWalletBytes,
  writeCatalog,
  writeSeed,
  writeWalletBytes,
  type CatalogWallet,
  type WalletCatalog,
} from './db'
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  decryptSeedPhrase,
  encryptSeedPhrase,
  getLoginAttempts,
  getNewPasswordValidationError,
  getPasswordStrength,
  isNewPasswordValid,
  isWrongPassword,
  recordFailedAttempt,
  resetLoginAttempts,
  unlockFailureMessage,
} from './password'
import {
  NETWORKS,
  type BirthdaySpec,
  type DerivedAddresses,
  type EstimatePayload,
  type FundingSource,
  type NetworkMode,
  type ResultMessage,
  type SendPayload,
  type Snapshot,
  type SyncCheckpoint,
  type SyncPayload,
  type SyncProgress,
  type WalletNetworkContext,
  type WalletPayload,
  type WasmStatus,
  type WorkerCall,
  type WorkerMessage,
  type WorkerRequest,
} from './protocol'
import { RAYON_REPLY_KIND, RayonHost, isRayonCommandMessage } from './rayon-host'
import { formatSyncEta, formatSyncHeight } from './sync-progress'

type Pending = {
  resolve: (data: unknown) => void
  reject: (err: Error) => void
}

type Screen =
  | 'welcome'
  | 'password'
  | 'create'
  | 'import'
  | 'upgrade'
  | 'home'
  | 'send'
  | 'settings'
  | 'general'
  | 'developer'
  | 'lock'
type Domain = 'shield' | 'public' | 'private'
type HistoryMode = 'new' | 'restore'
type RestoreMethod = 'date' | 'height'
type PasswordPurpose = 'create' | 'import' | 'upgrade'
type Sheet = 'none' | 'birthday' | 'incognito' | 'wallets' | 'delete' | 'network' | 'terms' | 'forgot'

const NETWORK_KEY = 'tg-zcash-network'
const AUTO_LOCK_KEY = 'tg-zcash-autolock-ms'
const DEFAULT_AUTO_LOCK_MS = 15 * 60 * 1000
const AUTO_LOCK_OPTIONS = [
  { value: 1 * 60 * 1000, label: '1 minute' },
  { value: 5 * 60 * 1000, label: '5 minutes' },
  { value: 15 * 60 * 1000, label: '15 minutes' },
  { value: 30 * 60 * 1000, label: '30 minutes' },
  { value: 60 * 60 * 1000, label: '1 hour' },
  { value: 4 * 60 * 60 * 1000, label: '4 hours' },
] as const

const DOMAINS: ReadonlyArray<{ id: Domain; label: string }> = [
  { id: 'shield', label: 'Shield' },
  { id: 'public', label: 'Public' },
  { id: 'private', label: 'Incognito' },
]

const pending = new Map<number, Pending>()
const app = required<HTMLElement>('app')
// 助记词和密码只留在这次页面会话里。锁定、刷新和切换网络都会清掉。
const sessionPhrases = new Map<string, string>()
const CREATE_PASSWORD_COPY =
  "This password is used to unlock your wallet. We cannot reset this password. If you lose it, you'll need to restore your wallet using your Secret Recovery Phrase."

let nextId = 1
let worker: Worker
let workerGeneration = 0
const rayonHost = new RayonHost()
rayonHost.setReply(reply => {
  worker.postMessage({ kind: RAYON_REPLY_KIND, reply })
})
let wasmReadyPromise = Promise.resolve()
let markWasmReady: (() => void) | null = null
let markWasmFailed: ((err: Error) => void) | null = null
let networkMode: NetworkMode = 'mainnet'
let sessionPassword: string | null = null
let pendingPassword: string | null = null
let pendingBirthday: BirthdaySpec | null = null
let passwordPurpose: PasswordPurpose = 'create'
let catalog: WalletCatalog = { activeId: null, wallets: [] }
let activeWalletId: string | null = null
let draftPhrase: string | null = null
let revealed = false
let savedConfirmed = false
let busy = false
let wasmReady = false
let wasmError = ''
let errorMessage = ''
let screen: Screen = 'welcome'
let domain: Domain = 'shield'
let incognitoEnabled = false
let sheet: Sheet = 'none'
let pendingDeleteId: string | null = null
let pendingNetwork: NetworkMode | null = null
let tokenMenuOpen = false
let historyMode: HistoryMode | null = null
let restoreMethod: RestoreMethod = 'date'
let heightDraft = ''
let dateDraft = ''
let birthdayError = ''
let importDraft = ''
let importError = ''
let unlockDraft = ''
let unlockError = ''
let passwordDraft = ''
let confirmDraft = ''
let showPassword = false
let showConfirm = false
let agreedToTerms = false
let passwordFieldError = ''
let upgradeDraft = ''
let upgradeError = ''
let lockTick = 0
let snapshot: Snapshot | null = null
let syncing = false
let syncGeneration = 0
let syncCaughtUp = false
let syncError = ''
let syncProgressView: SyncProgress | null = null
let sendTo = ''
let sendAmount = ''
let feeText = '—'
let feeError = ''
let feeKey = ''
let sendResult = ''
let estimateTimer = 0
let estimateSeq = 0
let autoLockMs = DEFAULT_AUTO_LOCK_MS
let autoLockTimer = 0
let copiedKind: 'shield' | 'transparent' | null = null
let settingsOrigin: Screen = 'home'

function required<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id)
  if (!node) throw new Error(`Missing #${id}`)
  return node as T
}

function readStoredNetwork(): NetworkMode {
  try {
    const stored = localStorage.getItem(NETWORK_KEY)
    if (stored === 'testnet' || stored === 'mainnet') return stored
  } catch {
    // 读不到已保存的选择时进入主网。
  }
  return 'mainnet'
}

function readStoredAutoLock(): number {
  try {
    const value = Number(localStorage.getItem(AUTO_LOCK_KEY))
    if (AUTO_LOCK_OPTIONS.some(option => option.value === value)) return value
  } catch {
    // 读不到时用默认 15 分钟。
  }
  return DEFAULT_AUTO_LOCK_MS
}

function storeAutoLock(value: number): void {
  localStorage.setItem(AUTO_LOCK_KEY, String(value))
}

function storeNetwork(mode: NetworkMode): void {
  localStorage.setItem(NETWORK_KEY, mode)
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => {
    if (char === '&') return '&amp;'
    if (char === '<') return '&lt;'
    if (char === '>') return '&gt;'
    if (char === '"') return '&quot;'
    return '&#39;'
  })
}

function wordCount(phrase: string): number {
  const trimmed = phrase.trim()
  if (!trimmed) return 0
  return trimmed.split(/\s+/).filter(Boolean).length
}

function parseHeight(value: string): number | null {
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const height = Number(trimmed)
  return Number.isSafeInteger(height) ? height : null
}

function unixFromDateInput(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const unix = Date.parse(`${value}T00:00:00Z`)
  if (!Number.isFinite(unix)) return null
  return Math.floor(unix / 1000)
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10)
}

function networkLabel(): string {
  return NETWORKS[networkMode].label
}

function currentNetworkContext(): WalletNetworkContext {
  const config = NETWORKS[networkMode]
  return {
    wasmNetwork: config.wasmNetwork,
    lightwalletdUrl: config.lightwalletdUrl,
    compactBlockCdn: config.compactBlockCdn,
    saplingHeight: config.saplingHeight,
  }
}

function activeEntry(): CatalogWallet | null {
  return catalog.wallets.find(wallet => wallet.id === activeWalletId) ?? null
}

function activePhrase(): string | null {
  if (!activeWalletId) return null
  return sessionPhrases.get(activeWalletId) ?? null
}

function nextWalletName(wallets: readonly { name: string }[]): string {
  const used = new Set(wallets.map(wallet => wallet.name))
  let number = 1
  while (used.has(`Wallet ${number}`)) number += 1
  return `Wallet ${number}`
}

function truncateMiddle(value: string): string {
  if (!value) return '—'
  if (value.length <= 18) return value
  return `${value.slice(0, 8)}…${value.slice(-6)}`
}

function shieldText(): string {
  return activeEntry()?.shieldAddress || snapshot?.unifiedAddress || ''
}

function transparentText(): string {
  return activeEntry()?.transparentAddress || snapshot?.transparentAddress || ''
}

function listShield(wallet: CatalogWallet): string {
  if (wallet.shieldAddress) return wallet.shieldAddress
  if (wallet.id === activeWalletId && snapshot?.unifiedAddress) return snapshot.unifiedAddress
  return ''
}

function bootTelegram(): void {
  const webApp = window.Telegram?.WebApp
  if (!webApp) return
  try {
    webApp.ready()
    webApp.expand()
  } catch {
    // 普通浏览器没有 Telegram 容器，页面仍可继续。
  }
}

function amountsReady(): boolean {
  if (syncing || syncError) return false
  return syncCaughtUp
}

function domainZats(card: Domain): string | null {
  if (card === 'private') return amountsReady() ? '0' : null
  if (!snapshot) return null
  return card === 'shield' ? snapshot.shieldedZats : snapshot.transparentZats
}

function spendableZats(card: Domain): bigint | null {
  const raw = domainZats(card)
  if (raw === null || !/^\d+$/.test(raw)) return null
  return BigInt(raw)
}

function fundingFor(card: Domain): FundingSource {
  return card === 'shield' ? 'shielded' : 'transparent'
}

function parsedSendAmount(): bigint | null {
  try {
    return zecTextToZatoshis(sendAmount)
  } catch {
    return null
  }
}

function homeSendDisabled(): boolean {
  return !activePhrase() || domain === 'private' || !wasmReady || busy
}

function canEstimate(): boolean {
  if (!activePhrase() || !wasmReady || busy || domain === 'private' || !amountsReady()) return false
  const available = spendableZats(domain)
  if (available === null || available <= 0n || !sendTo.trim()) return false
  const value = parsedSendAmount()
  return value !== null && value <= available
}

function submitBlocker(): string | null {
  if (!activePhrase()) return 'Send stays disabled until this session is unlocked.'
  if (domain === 'private') return 'Incognito send is disabled.'
  if (!amountsReady()) return 'Sync has not caught up.'
  const available = spendableZats(domain)
  if (available === null) return 'Balance is unavailable.'
  if (available <= 0n) return 'No spendable balance.'
  if (!sendTo.trim()) return 'Enter a destination.'
  const value = parsedSendAmount()
  if (value === null) return 'Enter a ZEC amount.'
  if (value > available) return 'Amount exceeds the spendable balance.'
  if (!feeKey) return feeError || 'Estimating fee.'
  return null
}

function syncHeightSuffix(): string {
  const view = syncProgressView
  if (!view || view.latestHeight <= 0) return ''
  return ` Height: ${formatSyncHeight(view.currentHeight)} / ${formatSyncHeight(view.latestHeight)}.`
}

function syncLine(): string {
  if (syncError) return syncError
  if (!syncing || !syncProgressView?.showProgress) return ''
  const { currentHeight, latestHeight, percent, etaMs } = syncProgressView
  const height = `Height: ${formatSyncHeight(currentHeight)} / ${formatSyncHeight(latestHeight)}`
  const eta =
    etaMs != null && etaMs > 0
      ? formatSyncEta(etaMs)
      : latestHeight > 0 && currentHeight >= latestHeight
        ? 'Finishing'
        : '—'
  const label = latestHeight > 0 && percent > 0 ? `${percent}%` : 'Syncing'
  return `${label} · ${height} · ETA: ${eta}`
}

function clearSendDraft(): void {
  sendTo = ''
  sendAmount = ''
  feeText = '—'
  feeError = ''
  feeKey = ''
  sendResult = ''
  window.clearTimeout(estimateTimer)
  estimateSeq += 1
}

function bumpAutoLock(): void {
  window.clearTimeout(autoLockTimer)
  if (!sessionPassword || !activeWalletId || screen === 'lock' || screen === 'upgrade') return
  autoLockTimer = window.setTimeout(() => {
    void lockWallet()
  }, autoLockMs)
}

function clearPasswordForm(): void {
  passwordDraft = ''
  confirmDraft = ''
  showPassword = false
  showConfirm = false
  agreedToTerms = false
  passwordFieldError = ''
}

function passwordFormReady(): boolean {
  return isNewPasswordValid(passwordDraft) && passwordDraft === confirmDraft && agreedToTerms
}

function clearSessionSecrets(): void {
  sessionPassword = null
  pendingPassword = null
  sessionPhrases.clear()
  draftPhrase = null
  revealed = false
  savedConfirmed = false
  importDraft = ''
  unlockDraft = ''
  passwordDraft = ''
  confirmDraft = ''
  upgradeDraft = ''
  showPassword = false
  showConfirm = false
}

function watermark(card: Domain): string {
  if (card === 'shield') {
    return '<svg class="home-balance-watermark" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2 4 5v6c0 5 3.4 8.4 8 11 4.6-2.6 8-6 8-11V5l-8-3z"/></svg>'
  }
  if (card === 'public') {
    return '<svg class="home-balance-watermark" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 5C7 5 2.7 8.1 1 12c1.7 3.9 6 7 11 7s9.3-3.1 11-7c-1.7-3.9-6-7-11-7zm0 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8z"/></svg>'
  }
  return '<svg class="home-balance-watermark" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M2 9c2.2-2 5.8-3 10-3s7.8 1 10 3l-1.8 6.2a3 3 0 0 1-2.8 2.1h-.8a2 2 0 0 1-1.8-1.2L12 14l-2.8 2.1a2 2 0 0 1-1.8 1.2h-.8a3 3 0 0 1-2.8-2.1L2 9z"/></svg>'
}

function cardHtml(card: Domain, label: string): string {
  const expanded = domain === card
  const extras: string[] = []
  if (expanded && card === 'public' && !incognitoEnabled) {
    extras.push(
      '<button class="incognito-add" type="button" data-action="open-incognito">+ Incognito</button>'
    )
  }
  if (expanded && amountsReady()) {
    extras.push(
      `<button id="card-send" class="card-send" type="button" data-action="open-send"${homeSendDisabled() ? ' disabled' : ''}>Send</button>`
    )
  }
  const body = expanded
    ? `<div class="home-balance-card-expanded">${watermark(card)}<div class="home-balance-card-extra">${extras.join('')}</div></div>`
    : ''
  return `<div class="home-balance-card home-balance-stack-card" data-balance-domain="${card}"${expanded ? ' data-expanded="true"' : ''}>
      <div class="home-balance-card-clip">
        <button class="home-balance-card-button" type="button" data-action="select-domain" data-domain="${card}" aria-pressed="${expanded}" aria-expanded="${expanded}" aria-label="${label} balance">
          <span class="home-balance-card-label"><span class="home-balance-indicator"></span>${label}</span>
          <span class="home-balance-card-amount" id="amount-${card}"></span>
        </button>
        <div class="home-balance-card-body"><div class="home-balance-card-body-clip">${body}</div></div>
      </div>
    </div>`
}

function wordsHtml(): string {
  const words = draftPhrase ? draftPhrase.split(' ') : []
  const cells = Array.from({ length: 24 }, (_, index) => {
    const word = revealed && words[index] ? escapeHtml(words[index]) : '••••'
    return `<li><span>${index + 1}</span>${word}</li>`
  }).join('')
  return `<ol class="words" aria-label="${revealed ? 'Recovery phrase' : 'Recovery phrase hidden'}">${cells}</ol>`
}

function welcomeHtml(): string {
  return `<section class="screen">
      <div class="home-bar">
        <p class="eyebrow">${escapeHtml(networkLabel())}</p>
        <button id="open-settings" class="settings-link" type="button" data-action="open-settings">Settings</button>
      </div>
      <h1>Wallet</h1>
      <div class="stack">
        <button id="create-wallet" class="primary" type="button" data-action="create">Create Wallet</button>
        <button id="import-wallet" class="secondary" type="button" data-action="import">Import wallet</button>
      </div>
      <p id="error" class="error" role="alert"></p>
    </section>`
}

function createHtml(): string {
  return `<section class="screen">
      <button class="ghost" type="button" data-action="back-onboarding">Back</button>
      <p class="eyebrow">${escapeHtml(networkLabel())}</p>
      <h1>Recovery phrase</h1>
      <p class="note">Write down these 24 words in order. This device stores them only in encrypted form.</p>
      ${wordsHtml()}
      <div class="row-actions">
        <button id="reveal-phrase" class="secondary" type="button" data-action="reveal">Reveal</button>
        <button id="copy-phrase" class="secondary" type="button" data-action="copy">Copy</button>
      </div>
      <label class="check">
        <input id="saved-phrase" type="checkbox" />
        <span>I have saved this recovery phrase</span>
      </label>
      <p id="create-status" class="note"></p>
      <button id="create-continue" class="primary" type="button" data-action="confirm-create">Continue</button>
      <p id="error" class="error" role="alert"></p>
    </section>`
}

function birthdaySheetHtml(): string {
  const minimum = NETWORKS[networkMode].saplingHeight
  const restore =
    historyMode === 'restore'
      ? `<div class="restore-block">
          <div class="methods" role="radiogroup" aria-label="Zcash history start">
            <button class="method" type="button" role="radio" data-action="restore-method" data-method="date" aria-checked="${restoreMethod === 'date'}">Date</button>
            <button class="method" type="button" role="radio" data-action="restore-method" data-method="height" aria-checked="${restoreMethod === 'height'}">Block height</button>
          </div>
          ${
            restoreMethod === 'height'
              ? `<label class="field"><span>Block height</span><input id="birthday-height" inputmode="numeric" autocomplete="off" aria-label="Zcash birthday height" placeholder="At least ${minimum.toLocaleString('en-US')}" /></label>`
              : `<label class="field"><span>Recovery start date</span><input id="birthday-date" type="date" min="2018-01-01" max="${todayUtc()}" aria-label="First ZEC transaction date" /></label>`
          }
        </div>`
      : ''
  return `<div class="sheet-backdrop" data-action="close-sheet">
      <div class="sheet home-wallet-sheet" role="dialog" aria-modal="true" aria-labelledby="birthday-title">
        <h2 id="birthday-title">Zcash account</h2>
        <div class="choices" role="radiogroup" aria-label="Zcash account setup">
          <button class="choice" type="button" role="radio" data-action="history-mode" data-mode="new" aria-checked="${historyMode === 'new'}">
            <span class="radio" aria-hidden="true"></span><span>New Zcash Account</span>
          </button>
          <button class="choice" type="button" role="radio" data-action="history-mode" data-mode="restore" aria-checked="${historyMode === 'restore'}">
            <span class="radio" aria-hidden="true"></span><span>Restore Zcash Account</span>
          </button>
        </div>
        ${restore}
        <p id="birthday-error" class="error" role="alert"></p>
        <div class="stack">
          <button id="birthday-continue" class="primary" type="button" data-action="confirm-birthday">Continue</button>
          <button class="ghost" type="button" data-action="close-birthday">Back</button>
        </div>
      </div>
    </div>`
}

function importHtml(): string {
  return `<section class="screen">
      <button class="ghost" type="button" data-action="back-onboarding">Back</button>
      <p class="eyebrow">${escapeHtml(networkLabel())}</p>
      <h1>Import wallet</h1>
      <label class="field">
        <span>Recovery phrase</span>
        <textarea id="import-phrase" rows="4" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Paste a 24-word phrase"></textarea>
      </label>
      <p id="import-error" class="error" role="alert"></p>
      <button id="import-continue" class="primary" type="button" data-action="confirm-import">Continue</button>
      <p id="error" class="error" role="alert"></p>
      ${sheet === 'birthday' ? birthdaySheetHtml() : ''}
    </section>`
}

function incognitoSheetHtml(): string {
  return `<div class="sheet-backdrop" data-action="close-sheet">
      <div class="sheet home-wallet-sheet" role="dialog" aria-modal="true" aria-labelledby="incognito-title">
        <h2 id="incognito-title">+ Incognito</h2>
        <div class="home-balance-card home-balance-preview preview-card" data-balance-domain="private" data-expanded="true" aria-hidden="true">
          <div class="home-balance-card-label"><span class="home-balance-indicator"></span>Incognito</div>
          ${watermark('private')}
        </div>
        <p>Create an Incognito balance on this device. Zcash Incognito stays at 0 ZEC. The same recovery phrase is the backup.</p>
        <button id="incognito-confirm" class="primary" type="button" data-action="confirm-incognito">Create Now</button>
      </div>
    </div>`
}

function walletSheetHtml(): string {
  const rows = catalog.wallets
    .map(wallet => {
      const selected = wallet.id === activeWalletId
      return `<div class="wallet-line">
        <button class="choice wallet-choice" type="button" data-action="switch-wallet" data-wallet-id="${escapeHtml(wallet.id)}" aria-checked="${selected}">
          <span class="radio" aria-hidden="true"></span>
          <span class="wallet-choice-copy">
            <span class="wallet-choice-name">${escapeHtml(wallet.name)}</span>
            <span class="wallet-choice-address">${escapeHtml(truncateMiddle(listShield(wallet)))}</span>
          </span>
        </button>
        <button class="wallet-delete" type="button" data-action="ask-delete" data-wallet-id="${escapeHtml(wallet.id)}">Delete</button>
      </div>`
    })
    .join('')
  return `<div class="sheet-backdrop" data-action="close-sheet">
      <div class="sheet home-wallet-sheet" role="dialog" aria-modal="true" aria-labelledby="wallets-title">
        <h2 id="wallets-title">Wallets</h2>
        <div class="choices" role="radiogroup" aria-label="Wallets">${rows}</div>
        <div class="stack sheet-actions">
          <button id="create-wallet" class="primary" type="button" data-action="create">Create wallet</button>
          <button id="import-wallet" class="secondary" type="button" data-action="import">Import wallet</button>
        </div>
      </div>
    </div>`
}

function deleteSheetHtml(): string {
  return `<div class="sheet-backdrop" data-action="close-sheet">
      <div class="sheet home-wallet-sheet" role="dialog" aria-modal="true" aria-labelledby="delete-title">
        <h2 id="delete-title">Delete wallet</h2>
        <p>The encrypted recovery phrase on this device will be removed with this wallet. Keep your written recovery phrase if you want to restore it.</p>
        <div class="stack">
          <button id="confirm-delete" class="danger" type="button" data-action="confirm-delete">Delete</button>
          <button class="ghost" type="button" data-action="cancel-delete">Cancel</button>
        </div>
      </div>
    </div>`
}

function networkSheetHtml(): string {
  const target = pendingNetwork ?? (networkMode === 'testnet' ? 'mainnet' : 'testnet')
  const enabling = target === 'testnet'
  const title = enabling ? 'Enable Testnet Mode?' : 'Return to Mainnet?'
  const confirm = enabling ? 'Enable & Restart' : 'Switch & Restart'
  return `<div class="sheet-backdrop" data-action="close-sheet">
      <div class="sheet home-wallet-sheet" role="dialog" aria-modal="true" aria-labelledby="network-title">
        <h2 id="network-title">${title}</h2>
        <p>This page will lock and restart on the selected network. Wallets stay on the network where they were created.</p>
        <div class="stack">
          <button id="confirm-network" class="primary" type="button" data-action="confirm-network">${confirm}</button>
          <button class="ghost" type="button" data-action="cancel-network">Cancel</button>
        </div>
      </div>
    </div>`
}

function homeHtml(): string {
  const cards = DOMAINS.filter(card => card.id !== 'private' || incognitoEnabled)
  const name = activeEntry()?.name ?? 'Wallet'
  const sheetHtml =
    sheet === 'incognito'
      ? incognitoSheetHtml()
      : sheet === 'wallets'
        ? walletSheetHtml()
        : sheet === 'delete'
          ? deleteSheetHtml()
          : ''
  return `<section class="screen" aria-label="Wallet balances">
      <div class="home-bar">
        <button id="wallet-switch" class="wallet-switch" type="button" data-action="open-wallets">${escapeHtml(name)}</button>
        <button id="open-settings" class="settings-link" type="button" data-action="open-settings">Settings</button>
      </div>
      <p class="eyebrow">${escapeHtml(networkLabel())}</p>
      <div class="total-row">
        <span class="eyebrow">Total</span>
        <strong id="total-amount"></strong>
        <span id="total-fiat" aria-label="Fiat unavailable">—</span>
      </div>
      <div class="home-balance-stack" role="group" aria-label="Wallet balance mode" data-active-domain="${domain}">
        ${cards.map(card => cardHtml(card.id, card.label)).join('')}
      </div>
      <p id="sync-status" class="sync-line" role="status" aria-live="polite"></p>
      <p id="mnemonic-banner" class="banner" hidden></p>
      <section class="stack" aria-label="Addresses">
        <h2>Addresses</h2>
        <button class="address-row" type="button" data-action="copy-address" data-kind="shield">
          <span>${copiedKind === 'shield' ? 'Copied' : 'Shield'}</span>
          <strong id="shield-address"></strong>
        </button>
        <button class="address-row" type="button" data-action="copy-address" data-kind="transparent">
          <span>${copiedKind === 'transparent' ? 'Copied' : 'Transparent'}</span>
          <strong id="transparent-address"></strong>
        </button>
      </section>
      <section aria-label="Tokens">
        <div class="token-row">
          <span class="token-mark" aria-hidden="true">Z</span>
          <span class="token-copy"><strong>ZEC</strong><small>Zcash</small></span>
          <span class="token-values"><strong id="token-amount"></strong><small id="token-fiat" aria-label="Fiat unavailable">—</small></span>
          <div class="token-menu-wrap">
            <button id="token-overflow" class="overflow" type="button" data-action="toggle-token-menu" aria-haspopup="menu" aria-expanded="${tokenMenuOpen}" aria-label="Token actions"${syncing ? ' disabled' : ''}>···</button>
            ${
              tokenMenuOpen
                ? `<div class="token-menu" role="menu"><button id="refresh-list" class="token-menu-item" type="button" role="menuitem" data-action="refresh-list"${syncing ? ' disabled' : ''}>Refresh list</button></div>`
                : ''
            }
          </div>
        </div>
      </section>
      <p id="error" class="error" role="alert"></p>
      ${sheetHtml}
    </section>`
}

function sendHtml(): string {
  const label = domain === 'shield' ? 'Shield' : domain === 'public' ? 'Public' : 'Incognito'
  return `<section class="screen">
      <button class="ghost" type="button" data-action="home">Back</button>
      <p class="eyebrow">${escapeHtml(networkLabel())}</p>
      <h1>Send</h1>
      <p id="send-domain">${label}</p>
      <form id="send-form" class="stack">
        <label class="field"><span>Destination</span><input id="send-to" autocomplete="off" spellcheck="false" /></label>
        <label class="field"><span>Amount (ZEC)</span><input id="send-amount" inputmode="decimal" autocomplete="off" placeholder="0.00" /></label>
        <p class="note">Estimated fee <strong id="send-fee">—</strong></p>
        <p id="send-fee-error" class="error" role="alert"></p>
        <p id="send-hint" class="hint"></p>
        <button id="send-submit" class="primary" type="submit">Send</button>
      </form>
      <p id="send-result"></p>
      <p id="error" class="error" role="alert"></p>
    </section>`
}

function settingsHtml(): string {
  return `<section class="screen settings-screen">
      <button class="ghost" type="button" data-action="close-settings">Back</button>
      <h1>Settings</h1>
      <div class="settings-menu">
        <button class="menu-row" type="button" data-action="open-general"><span>General</span><span aria-hidden="true">›</span></button>
        <button class="menu-row" type="button" data-action="open-developer"><span>Developer Settings</span><span aria-hidden="true">›</span></button>
      </div>
      <button id="lock-wallet" class="danger lock-wallet" type="button" data-action="lock"${activeWalletId ? '' : ' disabled'}>Lock Wallet</button>
    </section>`
}

function generalHtml(): string {
  const options = AUTO_LOCK_OPTIONS.map(
    option =>
      `<button class="lock-option" type="button" data-action="set-autolock" data-lock="${option.value}" aria-checked="${autoLockMs === option.value}">${option.label}</button>`
  ).join('')
  return `<section class="screen">
      <button class="ghost" type="button" data-action="open-settings">Back</button>
      <h1>General</h1>
      <div>
        <p class="field-label">Auto-lock Timer</p>
        <div class="option-grid" role="radiogroup" aria-label="Auto-lock Timer">${options}</div>
        <p class="note">Wallet will automatically lock after this period of inactivity</p>
      </div>
      <div>
        <p class="field-label">Theme (Coming soon)</p>
        <div class="option-row">
          <button class="lock-option" type="button" disabled>Light</button>
          <button class="lock-option" type="button" disabled aria-checked="true">Dark</button>
          <button class="lock-option" type="button" disabled>System</button>
        </div>
      </div>
      <div>
        <p class="field-label">Language (Coming soon)</p>
        <button class="menu-row coming-soon" type="button" disabled><span>English</span></button>
      </div>
      <p id="error" class="error" role="alert"></p>
    </section>`
}

function developerHtml(): string {
  const testnet = networkMode === 'testnet'
  return `<section class="screen">
      <button class="ghost" type="button" data-action="open-settings"${busy ? ' disabled' : ''}>Back</button>
      <h1>Developer Settings</h1>
      <button id="testnet-mode" class="switch-row" type="button" role="switch" aria-checked="${testnet}" data-action="ask-network"${busy ? ' disabled' : ''}>
        <span class="switch-copy">
          <span>Testnet Mode${testnet ? '<span class="badge">ACTIVE</span>' : ''}</span>
          <small>Show this page on Zcash testnet. Mainnet wallets stay separate.</small>
        </span>
        <span class="knob" data-on="${testnet}" aria-hidden="true"></span>
      </button>
      <p class="note">Switching locks the wallet and restarts the worker. Wallet data is not copied between networks.</p>
      <p id="error" class="error" role="alert"></p>
      ${sheet === 'network' ? networkSheetHtml() : ''}
    </section>`
}

function strengthMarkup(password: string): string {
  if (!password) return ''
  const { strength, score } = getPasswordStrength(password)
  const filled = Math.min(score, 4)
  const bars = Array.from({ length: 4 }, (_, index) => {
    const on = index < filled
    return `<span class="strength-bar" data-on="${on}" data-level="${escapeHtml(strength)}"></span>`
  }).join('')
  return `<div class="strength"><div class="strength-bars">${bars}</div><p class="note">${escapeHtml(strength)}</p></div>`
}

function secretField(id: string, label: string, placeholder: string, shown: boolean, autocomplete: string): string {
  return `<label class="field secret-field">
      <span>${label}</span>
      <input id="${id}" type="${shown ? 'text' : 'password'}" autocomplete="${autocomplete}" autocapitalize="off" spellcheck="false" placeholder="${placeholder}" />
      <button class="secret-toggle" type="button" data-action="toggle-secret" data-target="${id}">${shown ? 'Hide' : 'Show'}</button>
    </label>`
}

function termsSheetHtml(): string {
  return `<div class="sheet-backdrop" data-action="close-sheet">
      <div class="sheet home-wallet-sheet" role="dialog" aria-modal="true" aria-labelledby="terms-title">
        <h2 id="terms-title">Terms of Use</h2>
        <p>${CREATE_PASSWORD_COPY}</p>
        <button class="primary" type="button" data-action="close-terms">Close</button>
      </div>
    </div>`
}

function passwordHtml(): string {
  const importing = passwordPurpose === 'import'
  const description = importing
    ? 'Create a password to unlock your wallet. We cannot recover this password.'
    : CREATE_PASSWORD_COPY
  const submitText = importing ? 'Import Wallet' : 'Create'
  return `<section class="screen">
      <button class="ghost" type="button" data-action="back-onboarding">Back</button>
      <p class="eyebrow">${escapeHtml(networkLabel())}</p>
      <h1>Create Password</h1>
      <p class="note">${description}</p>
      <form id="password-form" class="stack">
        ${secretField('new-password', 'Password', `${PASSWORD_MIN_LENGTH}–${PASSWORD_MAX_LENGTH} characters`, showPassword, 'new-password')}
        <p id="password-policy-error" class="error" role="alert"></p>
        <div id="password-strength">${strengthMarkup(passwordDraft)}</div>
        ${secretField('confirm-password', 'Confirm Password', 'Confirm password', showConfirm, 'new-password')}
        <p id="confirm-error" class="error" role="alert"></p>
        <p class="note">* Use ${PASSWORD_MIN_LENGTH}–${PASSWORD_MAX_LENGTH} characters. Spaces and symbols are allowed; your password is used exactly as entered.</p>
        <label class="check">
          <input id="agree-terms" type="checkbox" />
          <span>I agree to the <button type="button" data-action="open-terms">Terms of Use</button></span>
        </label>
        <button id="password-submit" class="primary" type="submit">${submitText}</button>
      </form>
      <p id="error" class="error" role="alert"></p>
      ${sheet === 'terms' ? termsSheetHtml() : ''}
    </section>`
}

function upgradeHtml(): string {
  return `<section class="screen">
      <div class="home-bar">
        <p class="eyebrow">${escapeHtml(networkLabel())}</p>
        <button id="open-settings" class="settings-link" type="button" data-action="open-settings">Settings</button>
      </div>
      <h1>Set a password</h1>
      <p class="note">This wallet has no password yet. Paste its 24-word recovery phrase to confirm it, then create a password.</p>
      <form id="upgrade-form" class="stack">
        <label class="field">
          <span>Recovery phrase</span>
          <textarea id="upgrade-phrase" rows="4" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Paste a 24-word phrase"></textarea>
        </label>
        <p id="upgrade-error" class="error" role="alert"></p>
        <button id="upgrade-continue" class="primary" type="submit">Continue</button>
      </form>
      <p id="error" class="error" role="alert"></p>
    </section>`
}

function forgotSheetHtml(): string {
  return `<div class="sheet-backdrop" data-action="close-sheet">
      <div class="sheet home-wallet-sheet" role="dialog" aria-modal="true" aria-labelledby="forgot-title">
        <h2 id="forgot-title">Reset Wallet</h2>
        <p>If you forgot your password, you'll need to reset your wallet using your Secret Recovery Phrase.</p>
        <p>This removes wallets on both Mainnet and Testnet from this device.</p>
        <p class="note">Make sure you have your Secret Recovery Phrase before proceeding.</p>
        <div class="stack">
          <button id="confirm-forgot" class="danger" type="button" data-action="confirm-forgot">Reset Wallet</button>
          <button class="ghost" type="button" data-action="cancel-forgot">Cancel</button>
        </div>
      </div>
    </div>`
}

function lockHtml(): string {
  return `<section class="screen">
      <div class="home-bar">
        <p class="eyebrow">${escapeHtml(networkLabel())}</p>
        <button id="open-settings" class="settings-link" type="button" data-action="open-settings">Settings</button>
      </div>
      <h1>Enter your password</h1>
      <form id="unlock-form" class="stack">
        ${secretField('unlock-password', 'Password', 'Enter Password', showPassword, 'current-password')}
        <p id="unlock-error" class="error" role="alert"></p>
        <p id="lockout-note" class="lockout" role="status"></p>
        <button id="unlock-wallet" class="primary" type="submit">Unlock</button>
      </form>
      <button id="forgot-password" class="text-button" type="button" data-action="forgot-password">Forgot password?</button>
      <p id="error" class="error" role="alert"></p>
      ${sheet === 'forgot' ? forgotSheetHtml() : ''}
    </section>`
}

function render(): void {
  document.title = networkLabel()
  app.dataset.screen = screen
  if (screen === 'welcome') app.innerHTML = welcomeHtml()
  else if (screen === 'password') app.innerHTML = passwordHtml()
  else if (screen === 'create') app.innerHTML = createHtml()
  else if (screen === 'import') app.innerHTML = importHtml()
  else if (screen === 'upgrade') app.innerHTML = upgradeHtml()
  else if (screen === 'home') app.innerHTML = homeHtml()
  else if (screen === 'send') app.innerHTML = sendHtml()
  else if (screen === 'settings') app.innerHTML = settingsHtml()
  else if (screen === 'general') app.innerHTML = generalHtml()
  else if (screen === 'developer') app.innerHTML = developerHtml()
  else app.innerHTML = lockHtml()
  restoreFields()
  updateView()
}

function restoreFields(): void {
  const phrase = document.getElementById('import-phrase')
  if (phrase instanceof HTMLTextAreaElement) phrase.value = importDraft
  const unlock = document.getElementById('unlock-password')
  if (unlock instanceof HTMLInputElement) unlock.value = unlockDraft
  const created = document.getElementById('new-password')
  if (created instanceof HTMLInputElement) created.value = passwordDraft
  const confirm = document.getElementById('confirm-password')
  if (confirm instanceof HTMLInputElement) confirm.value = confirmDraft
  const upgrade = document.getElementById('upgrade-phrase')
  if (upgrade instanceof HTMLTextAreaElement) upgrade.value = upgradeDraft
  const agreed = document.getElementById('agree-terms')
  if (agreed instanceof HTMLInputElement) agreed.checked = agreedToTerms
  const height = document.getElementById('birthday-height')
  if (height instanceof HTMLInputElement) height.value = heightDraft
  const date = document.getElementById('birthday-date')
  if (date instanceof HTMLInputElement) date.value = dateDraft
  const saved = document.getElementById('saved-phrase')
  if (saved instanceof HTMLInputElement) saved.checked = savedConfirmed
  const to = document.getElementById('send-to')
  if (to instanceof HTMLInputElement) to.value = sendTo
  const amount = document.getElementById('send-amount')
  if (amount instanceof HTMLInputElement) amount.value = sendAmount
}

function setAmount(id: string, zats: string | null): void {
  const node = document.getElementById(id)
  if (!node) return
  if (!amountsReady()) {
    node.innerHTML = '<span class="balance-skeleton"></span><span class="sr-only">Syncing</span>'
    return
  }
  node.textContent = zats === null ? '—' : formatZatoshiAsZec(BigInt(zats))
}

function totalZats(): string | null {
  if (!amountsReady() || !snapshot?.shieldedZats || !snapshot.transparentZats) return null
  return (BigInt(snapshot.shieldedZats) + BigInt(snapshot.transparentZats)).toString()
}

function paintPassword(): void {
  const policy = passwordDraft ? getNewPasswordValidationError(passwordDraft) : null
  const mismatch = confirmDraft.length > 0 && passwordDraft !== confirmDraft ? 'Passwords do not match' : null
  const policyNode = document.getElementById('password-policy-error')
  if (policyNode) policyNode.textContent = policy ?? ''
  const confirmNode = document.getElementById('confirm-error')
  if (confirmNode) confirmNode.textContent = passwordFieldError || mismatch || ''
  const strength = document.getElementById('password-strength')
  if (strength) strength.innerHTML = strengthMarkup(passwordDraft)
  const submit = document.getElementById('password-submit')
  if (submit instanceof HTMLButtonElement) submit.disabled = !passwordFormReady() || busy || !wasmReady
}

function armLockTick(): void {
  window.clearTimeout(lockTick)
  if (screen !== 'lock' || !getLoginAttempts().isLocked) return
  lockTick = window.setTimeout(() => {
    if (screen === 'lock') updateView()
  }, 1000)
}

function paintLock(): void {
  const status = getLoginAttempts()
  const seconds = Math.ceil(status.lockRemainingMs / 1000)
  const input = document.getElementById('unlock-password')
  if (input instanceof HTMLInputElement) input.disabled = status.isLocked || busy
  const button = document.getElementById('unlock-wallet')
  if (button instanceof HTMLButtonElement) {
    button.disabled = !unlockDraft || status.isLocked || !wasmReady || busy
    button.textContent = status.isLocked ? `Locked (${seconds}s)` : 'Unlock'
  }
  const note = document.getElementById('lockout-note')
  if (note) note.textContent = status.isLocked ? `Account locked. Try again in ${seconds}s` : ''
  armLockTick()
}

function updateView(): void {
  const error = document.getElementById('error')
  if (error) error.textContent = errorMessage || wasmError
  const actionsReady = wasmReady && !busy
  for (const id of ['create-wallet', 'import-wallet']) {
    const button = document.getElementById(id)
    if (button instanceof HTMLButtonElement) button.disabled = !actionsReady
  }
  const reveal = document.getElementById('reveal-phrase')
  const copy = document.getElementById('copy-phrase')
  const createContinue = document.getElementById('create-continue')
  if (reveal instanceof HTMLButtonElement) {
    reveal.disabled = !draftPhrase || busy
    reveal.textContent = revealed ? 'Hide' : 'Reveal'
  }
  if (copy instanceof HTMLButtonElement) copy.disabled = !draftPhrase || busy
  if (createContinue instanceof HTMLButtonElement) {
    createContinue.disabled = !actionsReady || !draftPhrase || !savedConfirmed
  }
  const createStatus = document.getElementById('create-status')
  if (createStatus) createStatus.textContent = busy && !draftPhrase ? 'Generating recovery phrase.' : ''
  const importContinue = document.getElementById('import-continue')
  if (importContinue instanceof HTMLButtonElement) importContinue.disabled = !actionsReady
  const importErrorNode = document.getElementById('import-error')
  if (importErrorNode) importErrorNode.textContent = importError
  const unlockErrorNode = document.getElementById('unlock-error')
  if (unlockErrorNode) unlockErrorNode.textContent = unlockError
  const upgradeErrorNode = document.getElementById('upgrade-error')
  if (upgradeErrorNode) upgradeErrorNode.textContent = upgradeError
  const upgradeButton = document.getElementById('upgrade-continue')
  if (upgradeButton instanceof HTMLButtonElement) upgradeButton.disabled = !actionsReady
  const birthdayErrorNode = document.getElementById('birthday-error')
  if (birthdayErrorNode) birthdayErrorNode.textContent = birthdayError
  const birthdayContinue = document.getElementById('birthday-continue')
  if (birthdayContinue instanceof HTMLButtonElement) birthdayContinue.disabled = busy || !wasmReady
  const height = document.getElementById('birthday-height')
  if (height instanceof HTMLInputElement) height.setAttribute('aria-invalid', birthdayError ? 'true' : 'false')

  setAmount('amount-shield', domainZats('shield'))
  setAmount('amount-public', domainZats('public'))
  setAmount('amount-private', domainZats('private'))
  setAmount('total-amount', totalZats())
  setAmount('token-amount', domainZats(domain))
  const totalFiat = document.getElementById('total-fiat')
  if (totalFiat) totalFiat.textContent = '—'
  const tokenFiat = document.getElementById('token-fiat')
  if (tokenFiat) tokenFiat.textContent = '—'
  const syncStatus = document.getElementById('sync-status')
  if (syncStatus) {
    const text = syncLine()
    syncStatus.textContent = text
    syncStatus.hidden = text.length === 0
    syncStatus.dataset.sync = syncError ? 'error' : syncing ? 'syncing' : amountsReady() ? 'caught-up' : 'idle'
  }
  const shieldNode = document.getElementById('shield-address')
  if (shieldNode) shieldNode.textContent = shieldText() || '—'
  const transparentNode = document.getElementById('transparent-address')
  if (transparentNode) transparentNode.textContent = transparentText() || '—'
  const banner = document.getElementById('mnemonic-banner')
  if (banner) {
    const showBanner = snapshot?.accountId != null && !activePhrase()
    banner.hidden = !showBanner
    banner.textContent = showBanner ? 'Send stays disabled until this session is unlocked.' : ''
  }
  paintPassword()
  paintLock()
  const cardSend = document.getElementById('card-send')
  if (cardSend instanceof HTMLButtonElement) cardSend.disabled = homeSendDisabled()
  const refresh = document.getElementById('refresh-list')
  if (refresh instanceof HTMLButtonElement) refresh.disabled = syncing
  const overflow = document.getElementById('token-overflow')
  if (overflow instanceof HTMLButtonElement) overflow.disabled = syncing
  const fee = document.getElementById('send-fee')
  if (fee) fee.textContent = feeText
  const feeErrorNode = document.getElementById('send-fee-error')
  if (feeErrorNode) feeErrorNode.textContent = feeError
  const hint = document.getElementById('send-hint')
  if (hint) hint.textContent = screen === 'send' ? (submitBlocker() ?? '') : ''
  const submit = document.getElementById('send-submit')
  if (submit instanceof HTMLButtonElement) submit.disabled = busy || submitBlocker() !== null
  const result = document.getElementById('send-result')
  if (result) result.textContent = sendResult
}

function rpc<T>(request: WorkerCall, transfer: ArrayBuffer[] = []): Promise<T> {
  const id = nextId++
  const generation = workerGeneration
  const message = { ...request, id } as WorkerRequest
  return new Promise<T>((resolve, reject) => {
    pending.set(id, {
      resolve: data => resolve(data as T),
      reject,
    })
    if (generation !== workerGeneration) {
      pending.delete(id)
      reject(new Error('Worker reset'))
      return
    }
    if (transfer.length > 0) worker.postMessage(message, transfer)
    else worker.postMessage(message)
  })
}

async function withBusy<T>(action: () => Promise<T>): Promise<T> {
  busy = true
  errorMessage = ''
  updateView()
  try {
    return await action()
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : 'Unexpected error'
    throw err
  } finally {
    busy = false
    updateView()
  }
}

function applySnapshot(next: Snapshot): void {
  snapshot = next
}

// 只写回发起这次同步或发送的钱包。切换后的迟到结果直接丢掉。
async function storeDb(
  mode: NetworkMode,
  walletId: string,
  generation: number,
  payload: { dbBytes?: ArrayBuffer; saveError: string | null }
): Promise<void> {
  if (generation !== workerGeneration || walletId !== activeWalletId || mode !== networkMode) return
  if (payload.saveError) {
    errorMessage = `Wallet DB was not saved: ${payload.saveError}`
    return
  }
  if (!payload.dbBytes) return
  await writeWalletBytes(mode, walletId, payload.dbBytes)
}

function applyWasmStatus(status: WasmStatus): void {
  if (!status.loaded || !status.integrityOk) {
    wasmReady = false
    wasmError = status.error ?? 'WASM failed to load'
    updateView()
    return
  }
  wasmReady = true
  wasmError = ''
  updateView()
}

function onProgress(progress: SyncProgress): void {
  if (!syncing || syncGeneration !== workerGeneration) return
  applySnapshot(progress.snapshot)
  syncProgressView = progress
  if (screen === 'home' || screen === 'send') updateView()
}

function onCheckpoint(message: SyncCheckpoint): void {
  const walletId = activeWalletId
  const mode = networkMode
  const generation = workerGeneration
  if (!walletId || !syncing || syncGeneration !== generation) return
  void writeWalletBytes(mode, walletId, message.dbBytes).catch(err => {
    if (generation !== workerGeneration || walletId !== activeWalletId || mode !== networkMode) return
    errorMessage = `Wallet DB was not saved: ${err instanceof Error ? err.message : 'IndexedDB write failed'}`
    updateView()
  })
}

function onResult(message: ResultMessage): void {
  const waiter = pending.get(message.id)
  if (!waiter) return
  pending.delete(message.id)
  if (message.ok) waiter.resolve(message.data)
  else waiter.reject(new Error(message.error || 'Worker request failed'))
}

function onWorkerMessage(event: MessageEvent): void {
  const message: unknown = event.data
  if (isRayonCommandMessage(message)) {
    rayonHost.handle(message.command)
    return
  }
  if (!message || typeof message !== 'object' || !('kind' in message)) return
  const workerMessage = message as WorkerMessage
  if (workerMessage.kind === 'wasm-status') {
    applyWasmStatus(workerMessage)
    if (workerMessage.loaded && workerMessage.integrityOk) markWasmReady?.()
    else markWasmFailed?.(new Error(workerMessage.error ?? 'WASM failed to load'))
    return
  }
  if (workerMessage.kind === 'sync-progress') {
    onProgress(workerMessage)
    return
  }
  if (workerMessage.kind === 'sync-checkpoint') {
    onCheckpoint(workerMessage)
    return
  }
  if (workerMessage.kind === 'result') onResult(workerMessage)
}

function spawnWorker(): void {
  rayonHost.dispose()
  const generation = ++workerGeneration
  wasmReady = false
  const failPrevious = markWasmFailed
  wasmReadyPromise = new Promise<void>((resolve, reject) => {
    markWasmReady = () => {
      if (generation !== workerGeneration) return
      resolve()
    }
    markWasmFailed = err => {
      if (generation !== workerGeneration) return
      reject(err)
    }
  })
  failPrevious?.(new Error('Worker reset'))
  worker = new Worker(new URL('./zcash-worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = event => {
    if (generation !== workerGeneration) return
    onWorkerMessage(event as MessageEvent<WorkerMessage>)
  }
  worker.onerror = event => {
    console.error(event.message || 'The wallet worker failed')
    if (generation !== workerGeneration) return
    rayonHost.dispose()
    wasmReady = false
    wasmError = 'The wallet worker failed'
    markWasmFailed?.(new Error('The wallet worker failed'))
    updateView()
  }
}

function resetWorker(): Promise<void> {
  rayonHost.dispose()
  worker.onmessage = null
  worker.terminate()
  for (const waiter of pending.values()) waiter.reject(new Error('Worker reset'))
  pending.clear()
  spawnWorker()
  return wasmReadyPromise
}

async function openStoredWallet(id: string): Promise<void> {
  const generation = workerGeneration
  const mode = networkMode
  const bytes = await readWalletBytes(mode, id)
  if (generation !== workerGeneration || activeWalletId !== id || mode !== networkMode) return
  if (!bytes) throw new Error('Could not restore the wallet DB')
  const copy = new Uint8Array(bytes)
  const payload = await rpc<WalletPayload>(
    { op: 'open', dbBytes: copy.buffer, network: currentNetworkContext() },
    [copy.buffer]
  )
  if (generation !== workerGeneration || activeWalletId !== id || mode !== networkMode) return
  applySnapshot(payload.snapshot)
  updateView()
}

async function reopenPrevious(id: string): Promise<void> {
  activeWalletId = id
  const entry = catalog.wallets.find(wallet => wallet.id === id)
  if (entry) catalog.activeId = id
  try {
    await resetWorker()
    await openStoredWallet(id)
  } catch {
    // 上一把钱包恢复失败时保留目录，避免再开一把空库。
  }
}

async function runSync(): Promise<void> {
  const generation = workerGeneration
  const walletId = activeWalletId
  const mode = networkMode
  if (!walletId) return
  if (syncing && syncGeneration === generation) return
  syncGeneration = generation
  syncing = true
  syncError = ''
  syncCaughtUp = false
  syncProgressView = null
  updateView()
  try {
    const payload = await rpc<SyncPayload>({ op: 'sync' })
    if (generation !== workerGeneration || walletId !== activeWalletId || mode !== networkMode) return
    applySnapshot(payload.snapshot)
    await storeDb(mode, walletId, generation, payload)
    if (generation !== workerGeneration || walletId !== activeWalletId) return
    syncCaughtUp = payload.caughtUp
    if (!payload.caughtUp) {
      syncError = `Sync has not reached the chain tip.${syncHeightSuffix()}`
    }
  } catch (err) {
    if (generation !== workerGeneration) return
    if (err instanceof Error && err.message === 'Worker reset') return
    syncError = err instanceof Error ? err.message : 'Sync failed'
    syncCaughtUp = false
  } finally {
    if (generation !== workerGeneration) return
    syncing = false
    tokenMenuOpen = false
    if (screen === 'home') render()
    else updateView()
  }
}

async function provisionWallet(birthday: BirthdaySpec): Promise<void> {
  if (!draftPhrase || busy) return
  const phrase = draftPhrase
  const previousId = activeWalletId
  const mode = networkMode
  try {
    await withBusy(async () => {
      const derived = await rpc<DerivedAddresses>({
        op: 'derive',
        phrase,
        wasmNetwork: NETWORKS[mode].wasmNetwork,
      })
      if (catalog.wallets.some(wallet => wallet.transparentAddress === derived.transparent)) {
        throw new Error('This wallet is already on this device.')
      }
      await resetWorker()
      if (mode !== networkMode) return
      let payload: WalletPayload
      try {
        payload = await rpc<WalletPayload>({
          op: 'create',
          phrase,
          birthday,
          network: currentNetworkContext(),
        })
      } catch (err) {
        if (previousId && networkMode === mode && !(err instanceof Error && err.message === 'Worker reset')) {
          await reopenPrevious(previousId)
        }
        throw err
      }
      if (
        payload.snapshot.birthdayHeight === null ||
        payload.snapshot.birthdayHeight < NETWORKS[mode].saplingHeight
      ) {
        if (previousId && networkMode === mode) await reopenPrevious(previousId)
        throw new Error('Account birthday was not a usable block height')
      }
      if (!payload.dbBytes) throw new Error(payload.saveError ?? 'Wallet DB was not saved')
      const password = sessionPassword ?? pendingPassword
      if (!password) throw new Error('Create a password before saving this wallet.')
      const id = crypto.randomUUID()
      await writeWalletBytes(mode, id, payload.dbBytes)
      try {
        await writeSeed(id, await encryptSeedPhrase(phrase, password))
      } catch (err) {
        await deleteWalletBytes(mode, id).catch(() => undefined)
        throw err
      }
      const entry: CatalogWallet = {
        id,
        name: nextWalletName(catalog.wallets),
        createdAt: Date.now(),
        shieldAddress: derived.shield,
        transparentAddress: derived.transparent,
        incognito: false,
      }
      const nextCatalog: WalletCatalog = {
        activeId: id,
        wallets: [...catalog.wallets, entry],
      }
      try {
        await writeCatalog(mode, nextCatalog)
      } catch (err) {
        await deleteWalletBytes(mode, id).catch(() => undefined)
        await deleteSeed(id).catch(() => undefined)
        throw err
      }
      if (networkMode !== mode) return
      catalog = nextCatalog
      activeWalletId = id
      sessionPassword = password
      pendingPassword = null
      pendingBirthday = null
      sessionPhrases.set(id, phrase)
      draftPhrase = null
      revealed = false
      savedConfirmed = false
      importDraft = ''
      sheet = 'none'
      incognitoEnabled = false
      domain = 'shield'
      applySnapshot(payload.snapshot)
      screen = 'home'
      syncCaughtUp = false
      syncError = ''
      render()
    })
    await runSync()
  } catch (err) {
    if (err instanceof Error && err.message === 'Worker reset') return
    const message = err instanceof Error ? err.message : 'Account creation failed'
    if (sheet === 'birthday') {
      birthdayError = message
      errorMessage = ''
    } else if (screen === 'import') {
      importError = message
      errorMessage = ''
    } else if (screen === 'upgrade') {
      upgradeError = message
      errorMessage = ''
    } else {
      errorMessage = message
    }
    updateView()
  }
  bumpAutoLock()
}

async function generatePhrase(): Promise<void> {
  try {
    await withBusy(async () => {
      const result = await rpc<{ phrase: string }>({ op: 'generate' })
      const phrase = result.phrase.trim().replace(/\s+/g, ' ')
      if (wordCount(phrase) !== 24) throw new Error('Generated phrase was not 24 words')
      draftPhrase = phrase
      revealed = false
      savedConfirmed = false
    })
  } catch (err) {
    if (err instanceof Error && err.message === 'Worker reset') return
    errorMessage = err instanceof Error ? err.message : 'Could not generate a recovery phrase'
  }
  render()
}

async function confirmImport(): Promise<void> {
  if (busy || !wasmReady) return
  importError = ''
  const phrase = importDraft.trim().replace(/\s+/g, ' ')
  if (wordCount(phrase) !== 24) {
    importError = 'Mnemonic must be 24 words.'
    updateView()
    return
  }
  try {
    await withBusy(async () => {
      await rpc<{ words: number }>({ op: 'validate', phrase })
      const derived = await rpc<DerivedAddresses>({
        op: 'derive',
        phrase,
        wasmNetwork: NETWORKS[networkMode].wasmNetwork,
      })
      if (catalog.wallets.some(wallet => wallet.transparentAddress === derived.transparent)) {
        throw new Error('This wallet is already on this device.')
      }
      draftPhrase = phrase
    })
  } catch (err) {
    if (err instanceof Error && err.message === 'Worker reset') return
    importError = errorMessage || 'Mnemonic is invalid.'
    errorMessage = ''
    updateView()
    return
  }
  historyMode = null
  restoreMethod = 'date'
  birthdayError = ''
  sheet = 'birthday'
  render()
}

function openCreate(): void {
  if (!wasmReady || busy) return
  draftPhrase = null
  revealed = false
  savedConfirmed = false
  errorMessage = ''
  sheet = 'none'
  tokenMenuOpen = false
  pendingBirthday = null
  if (sessionPassword) {
    pendingPassword = null
    screen = 'create'
    render()
    void generatePhrase()
    return
  }
  passwordPurpose = 'create'
  pendingPassword = null
  clearPasswordForm()
  screen = 'password'
  render()
}

function openImport(): void {
  if (!wasmReady || busy) return
  draftPhrase = null
  revealed = false
  savedConfirmed = false
  importError = ''
  errorMessage = ''
  sheet = 'none'
  tokenMenuOpen = false
  screen = 'import'
  render()
}

function backFromOnboarding(): void {
  if (busy) return
  errorMessage = ''
  if (screen === 'password' && passwordPurpose === 'import') {
    clearPasswordForm()
    pendingPassword = null
    screen = 'import'
    sheet = 'birthday'
    render()
    return
  }
  if (screen === 'password' && passwordPurpose === 'upgrade') {
    clearPasswordForm()
    pendingPassword = null
    screen = 'upgrade'
    render()
    return
  }
  if (screen === 'create' && !sessionPassword) {
    draftPhrase = null
    revealed = false
    savedConfirmed = false
    pendingPassword = null
    passwordPurpose = 'create'
    clearPasswordForm()
    screen = 'password'
    render()
    return
  }
  draftPhrase = null
  revealed = false
  savedConfirmed = false
  importDraft = ''
  importError = ''
  birthdayError = ''
  historyMode = null
  pendingBirthday = null
  pendingPassword = null
  clearPasswordForm()
  if (catalog.wallets.length > 0 && sessionPassword) {
    sheet = 'wallets'
    screen = 'home'
    render()
  } else if (catalog.wallets.length > 0) {
    sheet = 'none'
    void showActiveGate()
  } else {
    sheet = 'none'
    screen = 'welcome'
    render()
  }
}

function selectDomain(next: Domain): void {
  if (next === 'private' && !incognitoEnabled) return
  domain = next
  render()
}

function openSend(): void {
  if (!amountsReady() || homeSendDisabled()) return
  clearSendDraft()
  screen = 'send'
  render()
}

async function confirmIncognito(): Promise<void> {
  const entry = activeEntry()
  if (!entry) return
  entry.incognito = true
  try {
    await writeCatalog(networkMode, catalog)
  } catch (err) {
    entry.incognito = false
    errorMessage = err instanceof Error ? err.message : 'Could not store the Incognito flag on this device.'
    updateView()
    return
  }
  incognitoEnabled = true
  domain = 'private'
  sheet = 'none'
  render()
}

function chosenBirthday(): BirthdaySpec | null {
  const minimum = NETWORKS[networkMode].saplingHeight
  if (historyMode === 'new') return { kind: 'tip' }
  if (historyMode !== 'restore') {
    birthdayError = 'Choose how to set up this Zcash account.'
    return null
  }
  if (restoreMethod === 'height') {
    const height = parseHeight(heightDraft)
    if (height === null || height < minimum) {
      birthdayError =
        height === null ? 'Enter a whole block height.' : `Block height must be an integer of at least ${minimum}.`
      return null
    }
    return { kind: 'height', height }
  }
  const unix = unixFromDateInput(dateDraft)
  if (unix === null) {
    birthdayError = 'Select a recovery start date.'
    return null
  }
  const minUnix = unixFromDateInput('2018-01-01')
  if (minUnix !== null && unix < minUnix) {
    birthdayError = 'Recovery start date is too early.'
    return null
  }
  return { kind: 'date', unixSeconds: unix }
}

async function confirmBirthday(): Promise<void> {
  if (!draftPhrase || busy) return
  birthdayError = ''
  const birthday = chosenBirthday()
  if (!birthday) {
    updateView()
    return
  }
  pendingBirthday = birthday
  if (sessionPassword) {
    await provisionWallet(birthday)
    return
  }
  passwordPurpose = 'import'
  pendingPassword = null
  clearPasswordForm()
  sheet = 'none'
  screen = 'password'
  render()
}

async function assertPhraseMatches(
  phrase: string,
  id: string,
  mode: NetworkMode
): Promise<DerivedAddresses> {
  await rpc<{ words: number }>({ op: 'validate', phrase })
  if (activeWalletId !== id || networkMode !== mode) throw new Error('Worker reset')
  const entry = catalog.wallets.find(wallet => wallet.id === id)
  if (!entry) throw new Error('Wallet is unavailable.')
  let expected = entry.transparentAddress
  if (!expected) {
    await openStoredWallet(id)
    if (activeWalletId !== id || networkMode !== mode) throw new Error('Worker reset')
    expected = snapshot?.transparentAddress || ''
  }
  if (!expected) throw new Error('Transparent address is unavailable.')
  const derived = await rpc<DerivedAddresses>({
    op: 'derive',
    phrase,
    wasmNetwork: NETWORKS[mode].wasmNetwork,
  })
  if (activeWalletId !== id || networkMode !== mode) throw new Error('Worker reset')
  if (derived.transparent !== expected) throw new Error('Recovery phrase does not match this wallet.')
  entry.shieldAddress = derived.shield
  entry.transparentAddress = derived.transparent
  await writeCatalog(mode, catalog)
  return derived
}

async function hydratePhrase(id: string): Promise<'ready' | 'upgrade' | 'lock'> {
  if (sessionPhrases.has(id)) return 'ready'
  const stored = await readSeed(id)
  if (!stored) return 'upgrade'
  if (!sessionPassword) return 'lock'
  try {
    sessionPhrases.set(id, await decryptSeedPhrase(stored, sessionPassword))
    return 'ready'
  } catch (error) {
    if (isWrongPassword(error)) return 'lock'
    throw error
  }
}

async function showActiveGate(): Promise<void> {
  const id = activeWalletId
  if (!id) {
    screen = 'welcome'
    render()
    return
  }
  let seeded = false
  try {
    seeded = (await readSeed(id)) !== null
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : 'Could not restore the wallet DB'
  }
  upgradeDraft = ''
  upgradeError = ''
  unlockDraft = ''
  unlockError = ''
  sheet = 'none'
  screen = seeded ? 'lock' : 'upgrade'
  render()
}

async function presentAccessGate(access: 'upgrade' | 'lock'): Promise<void> {
  sheet = 'none'
  tokenMenuOpen = false
  clearSendDraft()
  snapshot = null
  syncing = false
  syncError = ''
  syncCaughtUp = false
  syncProgressView = null
  if (access === 'upgrade') {
    if (activeWalletId) sessionPhrases.delete(activeWalletId)
    upgradeDraft = ''
    upgradeError = ''
    screen = 'upgrade'
  } else {
    clearSessionSecrets()
    unlockError = 'Incorrect password'
    screen = 'lock'
  }
  render()
  try {
    await resetWorker()
  } catch (err) {
    if (err instanceof Error && err.message === 'Worker reset') return
    errorMessage = err instanceof Error ? err.message : 'Could not restore the wallet DB'
    updateView()
  }
}

async function openUnlockedWallet(id: string): Promise<void> {
  try {
    await openStoredWallet(id)
    if (activeWalletId !== id || screen !== 'home') return
    if (!syncCaughtUp) await runSync()
    else render()
  } catch (err) {
    if (err instanceof Error && err.message === 'Worker reset') return
    errorMessage = err instanceof Error ? err.message : 'Could not restore the wallet DB'
    updateView()
  }
  bumpAutoLock()
}

async function activateWallet(id: string): Promise<void> {
  const entry = catalog.wallets.find(wallet => wallet.id === id)
  if (!entry) return
  let access: 'ready' | 'upgrade' | 'lock'
  try {
    access = await hydratePhrase(id)
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : 'Could not unlock this wallet'
    updateView()
    return
  }
  if (access !== 'ready') {
    catalog.activeId = id
    activeWalletId = id
    incognitoEnabled = entry.incognito
    try {
      await writeCatalog(networkMode, catalog)
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : 'Could not switch wallet'
      updateView()
      return
    }
    await presentAccessGate(access)
    return
  }
  if (id === activeWalletId) {
    sheet = 'none'
    screen = 'home'
    render()
    if (!snapshot) {
      try {
        await openStoredWallet(id)
        if (activeWalletId === id && screen === 'home' && !syncCaughtUp) await runSync()
      } catch (err) {
        if (err instanceof Error && err.message === 'Worker reset') return
        errorMessage = err instanceof Error ? err.message : 'Could not restore the wallet DB'
        updateView()
      }
    }
    bumpAutoLock()
    return
  }
  catalog.activeId = id
  try {
    await writeCatalog(networkMode, catalog)
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : 'Could not switch wallet'
    updateView()
    return
  }
  activeWalletId = id
  incognitoEnabled = entry.incognito
  if (domain === 'private' && !incognitoEnabled) domain = 'shield'
  clearSendDraft()
  snapshot = null
  syncError = ''
  syncCaughtUp = false
  syncProgressView = null
  syncing = false
  sheet = 'none'
  tokenMenuOpen = false
  errorMessage = ''
  screen = 'home'
  render()
  try {
    await resetWorker()
    if (activeWalletId !== id) return
    await openStoredWallet(id)
    if (activeWalletId !== id || screen !== 'home') return
    if (!syncCaughtUp) await runSync()
    else render()
  } catch (err) {
    if (err instanceof Error && err.message === 'Worker reset') return
    errorMessage = err instanceof Error ? err.message : 'Could not restore the wallet DB'
    updateView()
  }
  bumpAutoLock()
}

async function confirmDelete(): Promise<void> {
  const id = pendingDeleteId
  if (!id || busy) return
  const mode = networkMode
  const index = catalog.wallets.findIndex(wallet => wallet.id === id)
  if (index < 0) {
    pendingDeleteId = null
    sheet = 'wallets'
    render()
    return
  }
  const remaining = catalog.wallets.filter(wallet => wallet.id !== id)
  const deletingActive = activeWalletId === id
  const next = deletingActive
    ? (remaining[Math.min(index, Math.max(remaining.length - 1, 0))] ?? null)
    : activeEntry()
  sessionPhrases.delete(id)
  // 先卸下当前钱包，进行中的同步就不能再把字节写回即将删除的库。
  if (deletingActive) {
    activeWalletId = null
    syncing = false
  }
  const nextCatalog: WalletCatalog = { activeId: next?.id ?? null, wallets: remaining }
  try {
    await withBusy(async () => {
      await writeCatalog(mode, nextCatalog)
      await deleteWalletBytes(mode, id)
      await deleteSeed(id)
      if (networkMode !== mode) return
      catalog = nextCatalog
      pendingDeleteId = null
      if (!next) {
        snapshot = null
        incognitoEnabled = false
        domain = 'shield'
        sheet = 'none'
        tokenMenuOpen = false
        syncing = false
        clearSendDraft()
        screen = 'welcome'
        render()
        await resetWorker()
        return
      }
      if (deletingActive) {
        await activateWallet(next.id)
        return
      }
      sheet = 'wallets'
      screen = 'home'
      render()
    })
  } catch (err) {
    if (deletingActive && activeWalletId === null && catalog.wallets.some(wallet => wallet.id === id)) {
      activeWalletId = id
    }
    if (err instanceof Error && err.message === 'Worker reset') return
    errorMessage = err instanceof Error ? err.message : 'Could not delete the wallet'
    updateView()
  }
}

async function lockWallet(): Promise<void> {
  if (screen === 'lock' || screen === 'upgrade' || !activeWalletId) return
  const id = activeWalletId
  clearSessionSecrets()
  unlockError = ''
  upgradeError = ''
  sheet = 'none'
  tokenMenuOpen = false
  clearSendDraft()
  syncing = false
  window.clearTimeout(autoLockTimer)
  let seeded = true
  try {
    seeded = (await readSeed(id)) !== null
  } catch {
    seeded = true
  }
  if (activeWalletId !== id) return
  screen = seeded ? 'lock' : 'upgrade'
  render()
  try {
    await resetWorker()
  } catch (err) {
    if (screen !== 'lock' && screen !== 'upgrade') return
    if (err instanceof Error && err.message === 'Worker reset') return
    errorMessage = err instanceof Error ? err.message : 'Could not restore the wallet DB'
    updateView()
  }
}

async function unlockWallet(): Promise<void> {
  if (busy || !wasmReady || !activeWalletId || screen !== 'lock') return
  const status = getLoginAttempts()
  if (status.isLocked) {
    unlockError = `Account locked. Please wait ${Math.ceil(status.lockRemainingMs / 1000)} seconds.`
    updateView()
    return
  }
  const password = unlockDraft
  if (!password) {
    unlockError = 'Please enter your password'
    updateView()
    return
  }
  const id = activeWalletId
  const mode = networkMode
  unlockError = ''
  const stored = await readSeed(id)
  if (!stored) {
    screen = 'upgrade'
    render()
    return
  }
  let phrase: string
  try {
    phrase = await decryptSeedPhrase(stored, password)
  } catch (err) {
    if (isWrongPassword(err)) {
      unlockError = unlockFailureMessage(recordFailedAttempt())
      updateView()
      return
    }
    unlockError = err instanceof Error ? err.message : 'Wallet could not be unlocked. Try again.'
    updateView()
    return
  }
  try {
    await withBusy(async () => {
      await assertPhraseMatches(phrase, id, mode)
      if (activeWalletId !== id || screen !== 'lock' || networkMode !== mode) return
      resetLoginAttempts()
      sessionPassword = password
      sessionPhrases.set(id, phrase)
      unlockDraft = ''
      showPassword = false
      unlockError = ''
      screen = 'home'
      render()
    })
  } catch (err) {
    if (err instanceof Error && err.message === 'Worker reset') return
    unlockError = errorMessage || 'Recovery phrase does not match this wallet.'
    errorMessage = ''
    updateView()
    return
  }
  await openUnlockedWallet(id)
}

async function finishUpgrade(password: string): Promise<void> {
  const phrase = draftPhrase
  const id = activeWalletId
  const mode = networkMode
  if (!phrase || !id) return
  try {
    await withBusy(async () => {
      await writeSeed(id, await encryptSeedPhrase(phrase, password))
      if (activeWalletId !== id || networkMode !== mode) return
      sessionPassword = password
      pendingPassword = null
      sessionPhrases.set(id, phrase)
      draftPhrase = null
      upgradeDraft = ''
      clearPasswordForm()
      screen = 'home'
      render()
    })
  } catch (err) {
    if (err instanceof Error && err.message === 'Worker reset') return
    const message = errorMessage || 'Could not store the password on this device.'
    errorMessage = ''
    if (screen === 'password') passwordFieldError = message
    else upgradeError = message
    updateView()
    return
  }
  await openUnlockedWallet(id)
}

async function confirmUpgrade(): Promise<void> {
  if (busy || !wasmReady || !activeWalletId || screen !== 'upgrade') return
  const phrase = upgradeDraft.trim().replace(/\s+/g, ' ')
  if (wordCount(phrase) !== 24) {
    upgradeError = 'Mnemonic must be 24 words.'
    updateView()
    return
  }
  const id = activeWalletId
  const mode = networkMode
  upgradeError = ''
  try {
    await withBusy(async () => {
      await assertPhraseMatches(phrase, id, mode)
      if (activeWalletId !== id || screen !== 'upgrade' || networkMode !== mode) return
      draftPhrase = phrase
      if (sessionPassword) return
      passwordPurpose = 'upgrade'
      pendingPassword = null
      clearPasswordForm()
      screen = 'password'
    })
  } catch (err) {
    if (err instanceof Error && err.message === 'Worker reset') return
    upgradeError = errorMessage || 'Recovery phrase does not match this wallet.'
    errorMessage = ''
    updateView()
    return
  }
  if (sessionPassword && draftPhrase) {
    await finishUpgrade(sessionPassword)
    return
  }
  render()
}

async function submitPassword(): Promise<void> {
  if (busy) return
  const policyError = getNewPasswordValidationError(passwordDraft)
  if (policyError) {
    passwordFieldError = policyError
    updateView()
    return
  }
  if (passwordDraft !== confirmDraft) {
    passwordFieldError = 'Passwords do not match'
    updateView()
    return
  }
  if (!agreedToTerms) return
  const password = passwordDraft
  pendingPassword = password
  clearPasswordForm()
  if (passwordPurpose === 'create') {
    screen = 'create'
    render()
    await generatePhrase()
    return
  }
  if (passwordPurpose === 'upgrade') {
    await finishUpgrade(password)
    return
  }
  const birthday = pendingBirthday
  if (!birthday) {
    errorMessage = 'Choose how to set up this Zcash account.'
    updateView()
    return
  }
  await provisionWallet(birthday)
}

async function confirmForgot(): Promise<void> {
  if (busy) return
  try {
    await withBusy(async () => {
      await eraseAllWallets()
      resetLoginAttempts()
    })
  } catch (err) {
    if (err instanceof Error && err.message === 'Worker reset') return
    return
  }
  clearSessionSecrets()
  catalog = { activeId: null, wallets: [] }
  activeWalletId = null
  snapshot = null
  incognitoEnabled = false
  domain = 'shield'
  sheet = 'none'
  pendingBirthday = null
  syncing = false
  syncError = ''
  syncCaughtUp = false
  syncProgressView = null
  errorMessage = ''
  screen = 'welcome'
  render()
  try {
    await resetWorker()
  } catch (err) {
    if (err instanceof Error && err.message === 'Worker reset') return
  }
}

async function switchNetwork(target: NetworkMode): Promise<void> {
  if (target === networkMode || busy) return
  try {
    storeNetwork(target)
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : 'Could not store the network mode on this device.'
    updateView()
    return
  }
  clearSessionSecrets()
  unlockError = ''
  upgradeError = ''
  sheet = 'none'
  pendingNetwork = null
  pendingBirthday = null
  tokenMenuOpen = false
  clearSendDraft()
  snapshot = null
  syncing = false
  syncError = ''
  syncCaughtUp = false
  syncProgressView = null
  domain = 'shield'
  networkMode = target
  catalog = { activeId: null, wallets: [] }
  activeWalletId = null
  incognitoEnabled = false
  screen = 'welcome'
  render()
  try {
    await withBusy(async () => {
      catalog = await readCatalog(networkMode)
      activeWalletId = catalog.activeId
      const entry = activeEntry()
      incognitoEnabled = entry?.incognito ?? false
      if (!entry) {
        screen = 'welcome'
        render()
        await resetWorker()
        return
      }
      const seeded = (await readSeed(entry.id)) !== null
      screen = seeded ? 'lock' : 'upgrade'
      render()
      await resetWorker()
    })
  } catch (err) {
    if (err instanceof Error && err.message === 'Worker reset') return
    errorMessage = err instanceof Error ? err.message : 'Could not switch network'
    updateView()
  }
}

function setAutoLock(value: number): void {
  if (!AUTO_LOCK_OPTIONS.some(option => option.value === value)) return
  try {
    storeAutoLock(value)
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : 'Could not store the auto-lock timer.'
    updateView()
    return
  }
  autoLockMs = value
  errorMessage = ''
  render()
  bumpAutoLock()
}

function estimateIdentity(): string {
  return `${activeWalletId ?? ''}|${domain}|${sendTo.trim()}|${sendAmount.trim()}`
}

function scheduleEstimate(): void {
  window.clearTimeout(estimateTimer)
  feeText = '—'
  feeError = ''
  feeKey = ''
  updateView()
  if (!canEstimate()) return
  estimateTimer = window.setTimeout(() => {
    void runEstimate()
  }, 300)
}

async function runEstimate(): Promise<void> {
  if (!canEstimate()) return
  const key = estimateIdentity()
  const generation = workerGeneration
  const seq = ++estimateSeq
  try {
    const payload = await rpc<EstimatePayload>({
      op: 'estimate',
      to: sendTo,
      amount: sendAmount,
      funding: fundingFor(domain),
    })
    if (seq !== estimateSeq || key !== estimateIdentity() || generation !== workerGeneration) return
    feeText = payload.feeZec
    feeError = ''
    feeKey = key
  } catch (err) {
    if (seq !== estimateSeq || key !== estimateIdentity() || generation !== workerGeneration) return
    feeText = '—'
    feeError = err instanceof Error ? err.message : 'Fee estimate failed'
    feeKey = ''
  }
  updateView()
}

async function submitSend(): Promise<void> {
  const phrase = activePhrase()
  const walletId = activeWalletId
  const mode = networkMode
  const generation = workerGeneration
  if (submitBlocker() || !phrase || !walletId || snapshot?.accountId == null) return
  const to = sendTo
  const amount = sendAmount
  const funding = fundingFor(domain)
  try {
    await withBusy(async () => {
      const payload = await rpc<SendPayload>({ op: 'send', phrase, to, amount, funding })
      if (generation !== workerGeneration || walletId !== activeWalletId || mode !== networkMode) return
      applySnapshot(payload.snapshot)
      await storeDb(mode, walletId, generation, payload)
      if (generation !== workerGeneration) return
      sendResult =
        payload.outcome === 'submitted' && payload.txid
          ? `submitted txid ${payload.txid}`
          : `not submitted${payload.detail ? `: ${payload.detail}` : ''}`
    })
  } catch (err) {
    if (err instanceof Error && err.message === 'Worker reset') return
    if (generation !== workerGeneration) return
    const message = err instanceof Error ? err.message : 'Send failed'
    sendResult = message.startsWith('not submitted') ? message : `not submitted: ${message}`
    errorMessage = ''
    updateView()
  }
}

function onField(target: EventTarget | null): void {
  if (target instanceof HTMLTextAreaElement && target.id === 'import-phrase') {
    importDraft = target.value
    importError = ''
    const node = document.getElementById('import-error')
    if (node) node.textContent = ''
    return
  }
  if (target instanceof HTMLTextAreaElement && target.id === 'upgrade-phrase') {
    upgradeDraft = target.value
    upgradeError = ''
    const node = document.getElementById('upgrade-error')
    if (node) node.textContent = ''
    return
  }
  if (!(target instanceof HTMLInputElement)) return
  if (target.id === 'new-password') {
    passwordDraft = target.value
    passwordFieldError = ''
    paintPassword()
    return
  }
  if (target.id === 'confirm-password') {
    confirmDraft = target.value
    passwordFieldError = ''
    paintPassword()
    return
  }
  if (target.id === 'unlock-password') {
    unlockDraft = target.value
    unlockError = ''
    const node = document.getElementById('unlock-error')
    if (node) node.textContent = ''
    paintLock()
    return
  }
  if (target.id === 'birthday-height') {
    heightDraft = target.value
    birthdayError = ''
    const node = document.getElementById('birthday-error')
    if (node) node.textContent = ''
    target.setAttribute('aria-invalid', 'false')
    return
  }
  if (target.id === 'birthday-date') {
    dateDraft = target.value
    birthdayError = ''
    const node = document.getElementById('birthday-error')
    if (node) node.textContent = ''
    return
  }
  if (target.id === 'send-to') {
    sendTo = target.value
    scheduleEstimate()
    return
  }
  if (target.id === 'send-amount') {
    sendAmount = target.value
    scheduleEstimate()
  }
}

function walletIdFrom(node: HTMLElement): string | null {
  const id = node.dataset.walletId
  return id && catalog.wallets.some(wallet => wallet.id === id) ? id : null
}

function onClick(event: MouseEvent): void {
  const target = event.target
  if (!(target instanceof Element)) return
  const closedMenu = tokenMenuOpen && screen === 'home' && !target.closest('.token-menu-wrap')
  if (closedMenu) tokenMenuOpen = false
  const actionNode = target.closest<HTMLElement>('[data-action]')
  if (!actionNode || !app.contains(actionNode)) {
    if (closedMenu) render()
    return
  }
  const action = actionNode.dataset.action
  if (action === 'close-sheet') {
    if (!target.classList.contains('sheet-backdrop')) return
    if (sheet === 'delete') {
      pendingDeleteId = null
      sheet = 'wallets'
    } else {
      pendingNetwork = null
      sheet = 'none'
    }
    render()
    return
  }
  if (action === 'create') openCreate()
  else if (action === 'import') openImport()
  else if (action === 'back-onboarding') backFromOnboarding()
  else if (action === 'reveal') {
    if (!draftPhrase) return
    revealed = !revealed
    render()
  } else if (action === 'copy') void copyPhrase()
  else if (action === 'confirm-create') {
    if (!savedConfirmed || !draftPhrase) return
    void provisionWallet({ kind: 'tip' })
  } else if (action === 'confirm-import') void confirmImport()
  else if (action === 'history-mode') {
    const mode = actionNode.dataset.mode
    if (mode === 'new' || mode === 'restore') {
      historyMode = mode
      birthdayError = ''
      render()
    }
  } else if (action === 'restore-method') {
    const method = actionNode.dataset.method
    if (method === 'date' || method === 'height') {
      restoreMethod = method
      birthdayError = ''
      render()
    }
  } else if (action === 'confirm-birthday') void confirmBirthday()
  else if (action === 'close-birthday') {
    sheet = 'none'
    render()
  } else if (action === 'select-domain') {
    const next = actionNode.dataset.domain
    if (next === 'shield' || next === 'public' || next === 'private') selectDomain(next)
  } else if (action === 'open-incognito') {
    sheet = 'incognito'
    tokenMenuOpen = false
    render()
  } else if (action === 'confirm-incognito') void confirmIncognito()
  else if (action === 'open-send') openSend()
  else if (action === 'home') {
    screen = activeWalletId ? 'home' : 'welcome'
    sheet = 'none'
    render()
  } else if (action === 'open-wallets') {
    sheet = 'wallets'
    tokenMenuOpen = false
    render()
  } else if (action === 'switch-wallet') {
    const id = walletIdFrom(actionNode)
    if (id) void activateWallet(id)
  } else if (action === 'ask-delete') {
    const id = walletIdFrom(actionNode)
    if (!id) return
    pendingDeleteId = id
    sheet = 'delete'
    render()
  } else if (action === 'cancel-delete') {
    pendingDeleteId = null
    sheet = 'wallets'
    render()
  } else if (action === 'confirm-delete') void confirmDelete()
  else if (action === 'copy-address') {
    const kind = actionNode.dataset.kind
    if (kind === 'shield' || kind === 'transparent') void copyAddress(kind)
  } else if (action === 'toggle-token-menu') {
    if (syncing) return
    tokenMenuOpen = !tokenMenuOpen
    render()
  } else if (action === 'refresh-list') {
    if (syncing || !activeWalletId) return
    tokenMenuOpen = false
    render()
    void runSync()
  } else if (action === 'close-settings') {
    sheet = 'none'
    screen = settingsOrigin
    render()
  } else if (action === 'open-settings') {
    // 欢迎页、锁定页和升级页也要能打开设置，否则切到无法解锁的网络后无法切回。
    if (screen === 'welcome' || screen === 'home' || screen === 'lock' || screen === 'upgrade') settingsOrigin = screen
    else if (screen !== 'settings' && screen !== 'general' && screen !== 'developer') return
    sheet = 'none'
    screen = 'settings'
    render()
  } else if (action === 'open-general') {
    screen = 'general'
    render()
  } else if (action === 'open-developer') {
    sheet = 'none'
    screen = 'developer'
    render()
  } else if (action === 'set-autolock') {
    const value = Number(actionNode.dataset.lock)
    if (Number.isSafeInteger(value)) setAutoLock(value)
  } else if (action === 'ask-network') {
    if (busy) return
    pendingNetwork = networkMode === 'testnet' ? 'mainnet' : 'testnet'
    sheet = 'network'
    render()
  } else if (action === 'cancel-network') {
    pendingNetwork = null
    sheet = 'none'
    render()
  } else if (action === 'confirm-network') {
    const target = pendingNetwork
    if (target) void switchNetwork(target)
  } else if (action === 'lock') void lockWallet()
  else if (action === 'toggle-secret') {
    const targetId = actionNode.dataset.target
    if (targetId === 'confirm-password') showConfirm = !showConfirm
    else if (targetId === 'new-password' || targetId === 'unlock-password') showPassword = !showPassword
    else return
    const shown = targetId === 'confirm-password' ? showConfirm : showPassword
    const input = document.getElementById(targetId)
    if (input instanceof HTMLInputElement) input.type = shown ? 'text' : 'password'
    actionNode.textContent = shown ? 'Hide' : 'Show'
  } else if (action === 'open-terms') {
    event.preventDefault()
    sheet = 'terms'
    render()
  } else if (action === 'close-terms' || action === 'cancel-forgot') {
    sheet = 'none'
    render()
  } else if (action === 'forgot-password') {
    sheet = 'forgot'
    render()
  } else if (action === 'confirm-forgot') void confirmForgot()
}

async function copyText(value: string): Promise<boolean> {
  if (!value) return false
  try {
    await navigator.clipboard.writeText(value)
    return true
  } catch {
    errorMessage = 'Copy failed'
    updateView()
    return false
  }
}

async function copyPhrase(): Promise<void> {
  if (!draftPhrase) return
  const copied = await copyText(draftPhrase)
  if (!copied) return
  const button = document.getElementById('copy-phrase')
  if (button) {
    button.textContent = 'Copied'
    window.setTimeout(() => {
      if (button.isConnected) button.textContent = 'Copy'
    }, 1200)
  }
}

async function copyAddress(kind: 'shield' | 'transparent'): Promise<void> {
  const value = kind === 'shield' ? shieldText() : transparentText()
  const copied = await copyText(value)
  if (!copied) return
  copiedKind = kind
  render()
  window.setTimeout(() => {
    if (copiedKind !== kind) return
    copiedKind = null
    if (screen === 'home') render()
  }, 1200)
}

function bind(): void {
  app.addEventListener('click', onClick)
  app.addEventListener('input', event => {
    bumpAutoLock()
    onField(event.target)
  })
  app.addEventListener('change', event => {
    bumpAutoLock()
    const target = event.target
    if (target instanceof HTMLInputElement && target.id === 'saved-phrase') {
      savedConfirmed = target.checked
      updateView()
      return
    }
    if (target instanceof HTMLInputElement && target.id === 'agree-terms') {
      agreedToTerms = target.checked
      passwordFieldError = ''
      updateView()
      return
    }
    onField(target)
  })
  app.addEventListener('submit', event => {
    const form = event.target
    if (!(form instanceof HTMLFormElement)) return
    event.preventDefault()
    if (form.id === 'send-form') void submitSend()
    else if (form.id === 'unlock-form') void unlockWallet()
    else if (form.id === 'password-form') void submitPassword()
    else if (form.id === 'upgrade-form') void confirmUpgrade()
  })
  for (const name of ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const) {
    window.addEventListener(name, () => bumpAutoLock(), { passive: true })
  }
}

async function start(): Promise<void> {
  networkMode = readStoredNetwork()
  autoLockMs = readStoredAutoLock()
  const generation = workerGeneration
  try {
    await migrateLegacyWallet()
    if (generation !== workerGeneration) return
    catalog = await readCatalog(networkMode)
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : 'Could not restore the wallet DB'
    screen = 'welcome'
    render()
    return
  }
  if (generation !== workerGeneration) return
  activeWalletId = catalog.activeId
  const entry = activeEntry()
  if (!entry) {
    screen = 'welcome'
    render()
    return
  }
  incognitoEnabled = entry.incognito
  let seeded = false
  try {
    seeded = (await readSeed(entry.id)) !== null
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : 'Could not restore the wallet DB'
  }
  if (generation !== workerGeneration || activeWalletId !== entry.id) return
  screen = seeded ? 'lock' : 'upgrade'
  render()
}

bootTelegram()
bind()
spawnWorker()
void start()
