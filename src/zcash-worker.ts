import init, {
  WebWallet,
  generate_mnemonic,
  initThreadPool,
  mnemonic_to_addresses,
  mnemonic_to_spending_key,
  parse_unified_address,
  validate_mnemonic,
  type TransferEstimate,
  type TransferResult,
  type WalletSummary,
} from '@zcash-wasm/zcash_wallet_wasm.js'
import wasmUrl from '@zcash-wasm/zcash_wallet_wasm_bg.wasm?url'
import manifest from '@zcash-wasm/wasm-integrity.json'
import { formatZatoshiAsZec, zecTextToZatoshis } from './amount'
import {
  type BirthdaySpec,
  type DerivedAddresses,
  type EstimatePayload,
  type FundingSource,
  type ResultMessage,
  type SendPayload,
  type Snapshot,
  type SyncPayload,
  type SyncProgress,
  type WalletNetworkContext,
  type WalletPayload,
  type WasmNetwork,
  type WasmStatus,
  type WorkerRequest,
} from './protocol'
import {
  RAYON_KIND,
  SCAN_THREADS_FAILED,
  SCAN_THREAD_TIMEOUT_MS,
  installPageSpawnedWorkers,
  isRayonReplyMessage,
  scanThreadCount,
  scanThreadError,
} from './rayon-host'
import {
  CHECKPOINT_EVERY_N_BATCHES,
  REORG_STALL_MAX_ATTEMPTS,
  SESSION_SETUP_REFRESH_EVERY_N_BATCHES,
  advanceDisplayHeight,
  emptyEtaTracker,
  estimateEtaMs,
  initialDisplayHeight,
  isNearChainTip,
  noteEtaSample,
  readBatchRange,
  syncBaseHeight,
  syncBatchSize,
  syncPercent,
  safeNewWalletBirthdayHeight,
  type EtaTracker,
} from './sync-progress'

const CONFIRMATIONS = { trusted: 3, untrusted: 3 }
// 打开或创建时改成当前网络，避免沿用上一次的端点。
let wasmNetwork: WasmNetwork = 'test'
let lightwalletdUrl = 'https://zcash-wallet-grpc-testnet.deltarpc.com'
let compactBlockCdn: { baseUrl: string } | null = null
let saplingHeight = 280_000
const MARGINAL_FEE_ZATS = 5000n

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null
  postMessage: (message: unknown, transfer?: Transferable[]) => void
}

let wallet: WebWallet | null = null
let accountId: number | null = null
let requestedTip: number | null = null
let scanThreadsStarted = false

const rayonBridge = installPageSpawnedWorkers(command => {
  scope.postMessage({ kind: RAYON_KIND, command })
})

type Artifact = { path: string; role: string; bytes: number; sha256: string }

function wasmArtifact(): Artifact {
  const binary = (manifest.artifacts as Artifact[]).find(
    artifact => artifact.path === 'zcash_wallet_wasm_bg.wasm'
  )
  if (!binary || binary.role !== 'binary') {
    throw new Error('Zcash WASM binary is missing from the manifest')
  }
  return binary
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

function errorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string' && err) return err
  return 'Unexpected wallet error'
}

function redact(err: unknown, phrase?: string): string {
  let text = errorText(err)
  if (phrase) text = text.split(phrase).join('[redacted]')
  return text.slice(0, 600)
}

function postStatus(status: Omit<WasmStatus, 'kind'>): void {
  const message: WasmStatus = { kind: 'wasm-status', ...status }
  scope.postMessage(message)
}

function postProgress(progress: Omit<SyncProgress, 'kind'>): void {
  const message: SyncProgress = { kind: 'sync-progress', ...progress }
  scope.postMessage(message)
}

function postCheckpoint(dbBytes: ArrayBuffer): void {
  scope.postMessage({ kind: 'sync-checkpoint', dbBytes }, [dbBytes])
}

function postResult(id: number, data: unknown, transfer: ArrayBuffer[] = []): void {
  const message: ResultMessage = { kind: 'result', id, ok: true, data }
  if (transfer.length > 0) scope.postMessage(message, transfer)
  else scope.postMessage(message)
}

function postError(id: number, error: string): void {
  const message: ResultMessage = { kind: 'result', id, ok: false, error }
  scope.postMessage(message)
}

function threadFailure(
  isolated: boolean,
  byteLength: number | null,
  integrityOk: boolean,
  reason?: string
): WasmStatus {
  return {
    kind: 'wasm-status',
    loaded: false,
    integrityOk,
    byteLength,
    crossOriginIsolated: isolated,
    threads: null,
    threadDetail: 'pool-failed',
    error: scanThreadError(reason),
  }
}

async function startScanThreads(count: number): Promise<void> {
  let rejectSpawn: (error: Error) => void = () => {}
  const spawnFailed = new Promise<never>((_, reject) => {
    rejectSpawn = reject
  })
  spawnFailed.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(scanThreadError('Timed out'))), SCAN_THREAD_TIMEOUT_MS)
  })
  timedOut.catch(() => {})
  rayonBridge.setSpawnErrorHandler(reason => rejectSpawn(new Error(scanThreadError(reason))))
  try {
    await Promise.race([initThreadPool(count), spawnFailed, timedOut])
  } catch (err) {
    rayonBridge.releaseThreads()
    throw new Error(scanThreadError(errorText(err)))
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    rayonBridge.setSpawnErrorHandler(null)
  }
}

async function initializeWasm(): Promise<WasmStatus> {
  const binary = wasmArtifact()
  const response = await fetch(wasmUrl)
  if (!response.ok) throw new Error('Unable to load the Zcash WASM binary')
  const bytes = await response.arrayBuffer()
  if (bytes.byteLength !== binary.bytes || (await sha256Hex(bytes)) !== binary.sha256) {
    throw new Error('Zcash WASM binary integrity check failed')
  }
  // 这份二进制把线性内存固定成 shared。实例化成功说明这块内存已经能用。
  // Telegram 的 WKWebView 有时仍把 crossOriginIsolated 报成 false，不能据此放弃线程池。
  await init({ module_or_path: bytes })
  const isolated = typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated
  const count = scanThreadCount(navigator.hardwareConcurrency)
  try {
    await startScanThreads(count)
  } catch (err) {
    return threadFailure(isolated, bytes.byteLength, true, errorText(err))
  }
  scanThreadsStarted = true
  return {
    kind: 'wasm-status',
    loaded: true,
    integrityOk: true,
    byteLength: bytes.byteLength,
    crossOriginIsolated: isolated,
    threads: count,
    threadDetail: 'pool',
    error: null,
  }
}

const ready = initializeWasm()
void ready.then(
  status => postStatus(status),
  err =>
    postStatus({
      loaded: false,
      integrityOk: false,
      byteLength: null,
      crossOriginIsolated: typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated,
      threads: null,
      threadDetail: 'single',
      error: redact(err),
    })
)

function requireWallet(): WebWallet {
  if (!wallet) throw new Error('Wallet is not open')
  return wallet
}

function useNetwork(context: WalletNetworkContext): void {
  if (context.wasmNetwork !== 'test' && context.wasmNetwork !== 'main') {
    throw new Error('Network is invalid')
  }
  if (!context.lightwalletdUrl.startsWith('https://')) throw new Error('Lightwalletd URL is invalid')
  if (!Number.isSafeInteger(context.saplingHeight) || context.saplingHeight <= 0) {
    throw new Error('Sapling height is invalid')
  }
  const cdn = context.compactBlockCdn
  if (cdn !== null && (typeof cdn.baseUrl !== 'string' || !cdn.baseUrl.startsWith('https://'))) {
    throw new Error('Compact block CDN is invalid')
  }
  wasmNetwork = context.wasmNetwork
  lightwalletdUrl = context.lightwalletdUrl
  compactBlockCdn = cdn
  saplingHeight = context.saplingHeight
}

function replaceWallet(db: Uint8Array | null): void {
  if (wallet) {
    try {
      wallet.free()
    } catch {
      // 旧实例已失效时继续建新的。
    }
  }
  wallet = null
  accountId = null
  // 参数顺序：network、lightwalletd、db、confirmations、compact-block CDN、null。
  wallet = new WebWallet(wasmNetwork, lightwalletdUrl, db, CONFIRMATIONS, compactBlockCdn, null)
}

function asBigInt(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value))
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value)
  return null
}

function balanceEntries(raw: unknown): Array<{ id: number; balance: Record<string, unknown> }> {
  const entries: Array<{ id: number; balance: Record<string, unknown> }> = []
  const push = (id: unknown, balance: unknown) => {
    if (typeof balance !== 'object' || balance === null) return
    const numericId = typeof id === 'number' ? id : Number(id)
    if (!Number.isInteger(numericId)) return
    entries.push({ id: numericId, balance: balance as Record<string, unknown> })
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (Array.isArray(entry) && entry.length >= 2) push(entry[0], entry[1])
    }
    return entries
  }
  if (raw instanceof Map) {
    for (const [id, balance] of raw) push(id, balance)
  }
  return entries
}

function poolZats(balance: Record<string, unknown>, totalKey: string, confirmedKey: string): bigint {
  return asBigInt(balance[totalKey]) ?? asBigInt(balance[confirmedKey]) ?? 0n
}

function shieldedZatsOf(balance: Record<string, unknown>): bigint {
  return (
    poolZats(balance, 'sapling_total_balance', 'sapling_balance') +
    poolZats(balance, 'orchard_total_balance', 'orchard_balance') +
    poolZats(balance, 'ironwood_total_balance', 'ironwood_balance')
  )
}

function transparentZatsOf(balance: Record<string, unknown>): bigint {
  return asBigInt(balance.unshielded_total_balance) ?? asBigInt(balance.unshielded_balance) ?? 0n
}

function addressFields(value: unknown): { unified: string | null; transparent: string | null } {
  if (typeof value !== 'object' || value === null) return { unified: null, transparent: null }
  const record = value as { unified?: unknown; transparent?: unknown }
  const unified = typeof record.unified === 'string' && record.unified.length > 0 ? record.unified : null
  const transparent =
    typeof record.transparent === 'string' && record.transparent.length > 0 ? record.transparent : null
  return { unified, transparent }
}

function zecOf(zats: string | null): string | null {
  return zats === null ? null : formatZatoshiAsZec(BigInt(zats))
}

async function readSnapshot(): Promise<Snapshot> {
  const empty: Snapshot = {
    accountId,
    birthdayHeight: null,
    requestedTip,
    unifiedAddress: null,
    transparentAddress: null,
    chainTip: null,
    scannedHeight: null,
    shieldedZats: null,
    transparentZats: null,
    shieldedZec: null,
    transparentZec: null,
  }
  if (!wallet) return empty
  let summary: WalletSummary | undefined
  try {
    summary = await wallet.get_wallet_summary()
  } catch {
    summary = undefined
  }
  let chainTip: number | null = null
  let scannedHeight: number | null = null
  let shieldedZats: string | null = null
  let transparentZats: string | null = null
  if (summary) {
    try {
      chainTip = summary.chain_tip_height
      scannedHeight = summary.fully_scanned_height
      const entries = balanceEntries(summary.account_balances)
      const chosen = entries.find(entry => entry.id === accountId) ?? entries[0]
      if (chosen) {
        accountId = chosen.id
        shieldedZats = shieldedZatsOf(chosen.balance).toString()
        transparentZats = transparentZatsOf(chosen.balance).toString()
      } else if (accountId !== null) {
        shieldedZats = '0'
        transparentZats = '0'
      }
    } finally {
      summary.free()
    }
  }
  let birthdayHeight: number | null = null
  let unifiedAddress: string | null = null
  let transparentAddress: string | null = null
  if (accountId !== null) {
    birthdayHeight = await wallet.get_account_birthday(accountId)
    const addresses = addressFields(await wallet.get_unified_addresses(accountId))
    unifiedAddress = addresses.unified
    transparentAddress = addresses.transparent
  }
  return {
    accountId,
    birthdayHeight,
    requestedTip,
    unifiedAddress,
    transparentAddress,
    chainTip,
    scannedHeight,
    shieldedZats,
    transparentZats,
    shieldedZec: zecOf(shieldedZats),
    transparentZec: zecOf(transparentZats),
  }
}

async function exportDb(): Promise<ArrayBuffer> {
  const bytes = await requireWallet().db_to_bytes()
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

async function persistPayload(snapshot: Snapshot): Promise<WalletPayload> {
  try {
    const dbBytes = await exportDb()
    return { snapshot, saveError: null, dbBytes }
  } catch (err) {
    return { snapshot, saveError: redact(err) }
  }
}

function assertPhrase(phrase: string): string {
  const normalized = phrase.trim().replace(/\s+/g, ' ')
  const words = normalized.length === 0 ? [] : normalized.split(' ')
  if (words.length !== 24) throw new Error('Mnemonic must be 24 words')
  try {
    validate_mnemonic(normalized)
  } catch {
    throw new Error('Mnemonic is invalid')
  }
  return normalized
}

function nonempty(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function classifyTransfer(result: TransferResult): Pick<SendPayload, 'outcome' | 'txid' | 'detail'> {
  const transactions = Array.isArray(result.transactions) ? result.transactions : []
  const submitted = transactions.find(tx => tx.status === 'submitted' && nonempty(tx.txId))
  const successTxid = result.status === 'success' ? nonempty(result.finalTxId) : null
  const txid = nonempty(submitted?.txId) ?? successTxid
  if (txid && (submitted || result.status === 'success')) {
    return { outcome: 'submitted', txid, detail: result.status }
  }
  const failure = transactions.find(tx => nonempty(tx.errorMessage))
  const submission = transactions.find(tx => typeof tx.status === 'string')?.status
  const detail = [result.status, submission, nonempty(failure?.errorMessage)].filter(Boolean).join(': ')
  return {
    outcome: 'not submitted',
    txid: null,
    detail: detail || 'no txid',
  }
}

function spendableZats(snapshot: Snapshot, funding: FundingSource): bigint {
  const raw = funding === 'shielded' ? snapshot.shieldedZats : snapshot.transparentZats
  if (raw === null || !/^\d+$/.test(raw)) return 0n
  return BigInt(raw)
}

function assertSaplingHeight(height: number): void {
  if (!Number.isSafeInteger(height) || height < saplingHeight) {
    throw new Error(`Block height must be at least ${saplingHeight}`)
  }
}

function textField(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

// 只读派生。账户序号固定为 0，口令为空，生日不参与。shield 取 unified。
function deriveWalletAddresses(network: WasmNetwork, phrase: string): DerivedAddresses {
  const addresses = mnemonic_to_addresses(network, phrase, '', 0) as {
    unified?: unknown
    transparent?: unknown
    sapling?: unknown
    sapling_zs?: unknown
  }
  const unified = textField(addresses.unified)
  if ((!textField(addresses.sapling) || !textField(addresses.sapling_zs)) && unified) {
    try {
      const parsed = parse_unified_address(network, unified) as { sapling?: unknown }
      if (typeof parsed.sapling === 'string' && parsed.sapling) addresses.sapling = parsed.sapling
    } catch {
      // 拆不出 sapling 时仍返回 unified 与 transparent，不记录地址。
    }
  }
  const transparent = textField(addresses.transparent)
  if (!unified || !transparent) throw new Error('Could not derive wallet addresses')
  return { shield: unified, transparent }
}

async function heightFromDate(current: WebWallet, unixSeconds: number): Promise<number> {
  if (!Number.isSafeInteger(unixSeconds) || unixSeconds <= 0) {
    throw new Error('Recovery date is invalid')
  }
  const height = await current.get_block_by_time(unixSeconds)
  if (!Number.isSafeInteger(height)) throw new Error('Could not resolve a block height for that date')
  return height
}

async function resolveBirthday(current: WebWallet, spec: BirthdaySpec): Promise<number> {
  if (spec.kind === 'tip') {
    let raw: unknown
    try {
      raw = await current.get_latest_block()
    } catch {
      throw new Error('Chain tip is unavailable')
    }
    const tip = typeof raw === 'bigint' ? Number(raw) : raw
    const birthday = safeNewWalletBirthdayHeight(tip)
    if (birthday === null || typeof tip !== 'number') throw new Error('Chain tip is unavailable')
    requestedTip = tip
    assertSaplingHeight(birthday)
    return birthday
  }
  const height = spec.kind === 'date' ? await heightFromDate(current, spec.unixSeconds) : spec.height
  assertSaplingHeight(height)
  try {
    const tip = await current.get_latest_height()
    requestedTip = Number.isSafeInteger(tip) && tip > 0 ? tip : null
  } catch {
    requestedTip = null
  }
  return height
}

function readFeeZats(estimate: TransferEstimate): string {
  if (typeof estimate.feeZats !== 'string' || !/^\d+$/.test(estimate.feeZats)) {
    throw new Error('Fee estimate is unavailable')
  }
  return estimate.feeZats
}

async function estimateTransfer(to: string, amount: string, funding: FundingSource): Promise<EstimatePayload> {
  const destination = to.trim()
  if (!destination) throw new Error('Destination is required')
  const value = zecTextToZatoshis(amount)
  const current = requireWallet()
  if (accountId === null) throw new Error('Create an account before sending')
  const snapshot = await readSnapshot()
  const spendable = spendableZats(snapshot, funding)
  if (spendable <= 0n) throw new Error('No spendable balance')
  if (value > spendable) throw new Error('Amount exceeds the spendable balance')
  const estimate = await current.estimate_transfer(
    accountId,
    destination,
    value,
    funding,
    null,
    MARGINAL_FEE_ZATS,
    null
  )
  const feeZats = readFeeZats(estimate)
  return { feeZats, feeZec: formatZatoshiAsZec(BigInt(feeZats)) }
}

async function sendTransfer(
  phrase: string,
  to: string,
  amount: string,
  funding: FundingSource
): Promise<SendPayload> {
  const destination = to.trim()
  if (!destination) throw new Error('Destination is required')
  const value = zecTextToZatoshis(amount)
  const current = requireWallet()
  if (accountId === null) throw new Error('Create an account before sending')
  const before = await readSnapshot()
  const spendable = spendableZats(before, funding)
  if (spendable <= 0n || value > spendable) {
    const payload = await persistPayload(before)
    return {
      ...payload,
      outcome: 'not submitted',
      txid: null,
      detail: spendable <= 0n ? 'No spendable balance' : 'Amount exceeds the spendable balance',
    }
  }
  const usk = mnemonic_to_spending_key(wasmNetwork, phrase, '', 0)
  let outcome: Pick<SendPayload, 'outcome' | 'txid' | 'detail'>
  try {
    await current.estimate_transfer(accountId, destination, value, funding, null, MARGINAL_FEE_ZATS, null)
    const transfer = await current.oneclick_transfer(
      accountId,
      destination,
      value,
      usk,
      funding,
      null,
      MARGINAL_FEE_ZATS,
      null
    )
    outcome = classifyTransfer(transfer)
  } catch (err) {
    try {
      usk.free()
    } catch {
      // oneclick 会在调用时接管 spending key。
    }
    outcome = { outcome: 'not submitted', txid: null, detail: redact(err, phrase) }
  }
  const snapshot = await readSnapshot()
  const payload = await persistPayload(snapshot)
  return { ...payload, ...outcome }
}

async function requireNetworkTip(current: WebWallet): Promise<number> {
  const tip = await current.get_latest_height()
  if (!Number.isSafeInteger(tip) || tip <= 0) throw new Error('Chain tip is unavailable')
  return tip
}

async function observedTip(current: WebWallet, latestHeight: number, snapshot: Snapshot): Promise<number> {
  let tip = latestHeight
  try {
    tip = Math.max(tip, await requireNetworkTip(current))
  } catch {
    // 单批读链尖失败时沿用本会话已经见过的高度，不能据此把同步标成完成。
  }
  if (snapshot.chainTip != null) tip = Math.max(tip, snapshot.chainTip)
  return tip
}

type ScanCursor = {
  syncBase: number
  displayHeight: number
  displayedScannedBlocks: number
  latestHeight: number
  eta: EtaTracker
}

function scanProgress(
  phase: SyncProgress['phase'],
  batch: number,
  processed: boolean,
  snapshot: Snapshot,
  cursor: ScanCursor,
  caughtUp: boolean
): Omit<SyncProgress, 'kind'> {
  const scanned = snapshot.scannedHeight ?? 0
  const percent = syncPercent(cursor.displayHeight, cursor.syncBase, cursor.latestHeight, caughtUp)
  return {
    phase,
    batch,
    processed,
    capped: false,
    currentHeight: cursor.displayHeight,
    latestHeight: cursor.latestHeight,
    percent,
    etaMs: estimateEtaMs(cursor.eta, Math.max(0, cursor.latestHeight - cursor.displayHeight), !caughtUp),
    showProgress: !caughtUp && !isNearChainTip(scanned, cursor.latestHeight),
    snapshot,
  }
}

function liftDisplay(cursor: ScanCursor, scanned: number): void {
  const next = Math.min(Math.max(scanned, cursor.syncBase), cursor.latestHeight)
  if (next <= cursor.displayHeight) return
  cursor.displayHeight = next
  cursor.displayedScannedBlocks = Math.max(cursor.displayedScannedBlocks, next - cursor.syncBase)
}

async function checkpointScan(): Promise<void> {
  try {
    postCheckpoint(await exportDb())
  } catch {
    // 结束时还会再保存一次。检查点失败不中断已经扫过的批次。
  }
}

async function syncWallet(): Promise<SyncPayload> {
  if (!scanThreadsStarted) throw new Error(SCAN_THREADS_FAILED)
  const current = requireWallet()
  if (accountId === null) throw new Error('Create an account before syncing')
  const started = await readSnapshot()
  const birthday = started.birthdayHeight ?? 0
  const fullyScanned = started.scannedHeight ?? 0
  const latestHeight = Math.max(await requireNetworkTip(current), started.chainTip ?? 0)
  const syncBase = syncBaseHeight(fullyScanned, birthday)
  const displayHeight = initialDisplayHeight(fullyScanned, birthday, latestHeight)
  const cursor: ScanCursor = {
    syncBase,
    displayHeight,
    displayedScannedBlocks: Math.max(0, displayHeight - syncBase),
    latestHeight,
    eta: emptyEtaTracker(),
  }
  let caughtUp = fullyScanned >= cursor.latestHeight && cursor.latestHeight > 0
  postProgress(scanProgress('setup', 0, false, started, cursor, caughtUp))
  if (caughtUp) {
    postProgress(scanProgress('done', 0, false, started, cursor, true))
    const payload = await persistPayload(started)
    return { ...payload, batches: 0, caughtUp: true, capped: false }
  }

  let sessionSetupDone = false
  try {
    await current.sync_session_setup()
    sessionSetupDone = true
  } catch {
    // 会话准备失败时，每个批次自己刷新链尖和透明 UTXO。
  }

  let batches = 0
  let batchesSinceRefresh = 0
  let forceRefreshNext = false
  let stallKey = ''
  let stallCount = 0
  let snapshot = started

  while (!caughtUp) {
    const refresh = !sessionSetupDone || forceRefreshNext || batchesSinceRefresh >= SESSION_SETUP_REFRESH_EVERY_N_BATCHES
    forceRefreshNext = false
    const size = syncBatchSize(Math.max(0, cursor.latestHeight - cursor.displayHeight))
    const batchStarted = performance.now()
    const journal = await current.prepare_sync_batch(size, refresh)
    batchesSinceRefresh = refresh ? 0 : batchesSinceRefresh + 1

    if (!journal) {
      snapshot = await readSnapshot()
      cursor.latestHeight = await observedTip(current, cursor.latestHeight, snapshot)
      const scanned = snapshot.scannedHeight ?? 0
      liftDisplay(cursor, scanned)
      if (scanned >= cursor.latestHeight) {
        caughtUp = true
        break
      }
      // refresh=false 只消化上一次会话准备排进队列的区间。队列空了但链尖还在前面时，再刷新一次。
      if (!refresh) {
        forceRefreshNext = true
        continue
      }
      const processed = await current.sync_next_batch(size)
      snapshot = await readSnapshot()
      cursor.latestHeight = await observedTip(current, cursor.latestHeight, snapshot)
      const afterScanned = snapshot.scannedHeight ?? 0
      liftDisplay(cursor, afterScanned)
      noteEtaSample(cursor.eta, Math.max(0, afterScanned - scanned), performance.now() - batchStarted)
      if (afterScanned >= cursor.latestHeight) {
        caughtUp = true
        break
      }
      if (processed) postProgress(scanProgress('batch', batches + 1, true, snapshot, cursor, false))
      break
    }

    const range = readBatchRange(journal)
    if (!range) throw new Error('Sync batch did not include a block range')
    const previousHeight = cursor.displayHeight
    const advanced = advanceDisplayHeight({
      syncBase: cursor.syncBase,
      latestHeight: cursor.latestHeight,
      previousHeight,
      displayedScannedBlocks: cursor.displayedScannedBlocks,
      rangeStart: range.rangeStart,
      rangeEnd: range.rangeEnd,
    })
    cursor.displayHeight = advanced.displayHeight
    cursor.displayedScannedBlocks = advanced.displayedScannedBlocks
    snapshot = await readSnapshot()
    cursor.latestHeight = await observedTip(current, cursor.latestHeight, snapshot)
    liftDisplay(cursor, snapshot.scannedHeight ?? 0)
    noteEtaSample(cursor.eta, Math.max(0, cursor.displayHeight - previousHeight), performance.now() - batchStarted)
    batches += 1
    const nextStallKey = `${range.rangeStart}:${range.rangeEnd}:${snapshot.scannedHeight ?? 0}`
    if (nextStallKey === stallKey) stallCount += 1
    else {
      stallCount = 0
      stallKey = nextStallKey
    }
    postProgress(scanProgress('batch', batches, true, snapshot, cursor, false))
    if (batches % CHECKPOINT_EVERY_N_BATCHES === 0) await checkpointScan()
    if (stallCount >= REORG_STALL_MAX_ATTEMPTS) break
    if ((snapshot.scannedHeight ?? 0) >= cursor.latestHeight) {
      caughtUp = true
      break
    }
  }

  // 扫完时新出的块留给下一次同步。这里如果再抬高目标，刚追上的会话会被标成失败。
  if (!caughtUp) {
    snapshot = await readSnapshot()
    cursor.latestHeight = await observedTip(current, cursor.latestHeight, snapshot)
    const finalScanned = snapshot.scannedHeight ?? 0
    liftDisplay(cursor, finalScanned)
    caughtUp = finalScanned >= cursor.latestHeight && cursor.latestHeight > 0
  } else {
    snapshot = await readSnapshot()
    liftDisplay(cursor, snapshot.scannedHeight ?? 0)
  }
  postProgress(scanProgress('done', batches, false, snapshot, cursor, caughtUp))
  const payload = await persistPayload(snapshot)
  return { ...payload, batches, caughtUp, capped: false }
}

async function dispatch(request: WorkerRequest): Promise<unknown> {
  switch (request.op) {
    case 'generate':
      return { phrase: generate_mnemonic(24) }
    case 'validate':
      assertPhrase(request.phrase)
      return { words: 24 }
    case 'derive':
      return deriveWalletAddresses(request.wasmNetwork, assertPhrase(request.phrase))
    case 'open': {
      useNetwork(request.network)
      const db = request.dbBytes ? new Uint8Array(request.dbBytes) : null
      replaceWallet(db)
      const snapshot = await readSnapshot()
      return { snapshot, saveError: null }
    }
    case 'create': {
      const phrase = assertPhrase(request.phrase)
      useNetwork(request.network)
      if (request.birthday.kind === 'height') assertSaplingHeight(request.birthday.height)
      // 新助记词是另一把钥匙。沿用已打开的库会撞上固定账户名 spike。
      replaceWallet(null)
      const current = requireWallet()
      const birthday = await resolveBirthday(current, request.birthday)
      assertSaplingHeight(birthday)
      accountId = await current.create_account('spike', phrase, 0, birthday, '')
      const snapshot = await readSnapshot()
      return persistPayload(snapshot)
    }
    case 'sync':
      return syncWallet()
    case 'estimate':
      return estimateTransfer(request.to, request.amount, request.funding)
    case 'send':
      return sendTransfer(assertPhrase(request.phrase), request.to, request.amount, request.funding)
    default:
      throw new Error('Unknown worker request')
  }
}

let queue: Promise<void> = Promise.resolve()

function enqueue(job: () => Promise<void>): void {
  queue = queue.then(job, job)
}

scope.onmessage = (event: MessageEvent) => {
  if (isRayonReplyMessage(event.data)) {
    rayonBridge.receive(event.data.reply)
    return
  }
  const request = event.data as WorkerRequest
  if (!request || typeof request.id !== 'number' || typeof request.op !== 'string') return
  enqueue(async () => {
    const phrase = 'phrase' in request ? request.phrase : undefined
    try {
      await ready
      const data = await dispatch(request)
      const dbBytes =
        typeof data === 'object' && data !== null && 'dbBytes' in data && data.dbBytes instanceof ArrayBuffer
          ? data.dbBytes
          : undefined
      postResult(request.id, data, dbBytes ? [dbBytes] : [])
    } catch (err) {
      postError(request.id, redact(err, phrase))
    }
  })
}
