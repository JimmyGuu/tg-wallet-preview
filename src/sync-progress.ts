// 与钱包 zcash-wallet-runtime 的展示口径一致：进度从 birthday（或已扫高度）算到当前见过的链尖。

export const SYNC_BATCH_MAX = 5_000
export const SYNC_BATCH_MID = 5_000
export const SYNC_BATCH_MIN = 1_000
export const SESSION_SETUP_REFRESH_EVERY_N_BATCHES = 20
export const CHECKPOINT_EVERY_N_BATCHES = 10
export const SILENT_SYNC_THRESHOLD_BLOCKS = 2
export const MIN_BATCH_MS_FOR_ETA = 5_000
export const REORG_STALL_MAX_ATTEMPTS = 5
// 新账户生日留在链尖以下，避免重组把第一笔入账推到生日之前。
export const ZCASH_NEW_WALLET_REORG_BUFFER = 100

export type EtaTracker = {
  elapsedMs: number
  scannedBlocks: number
  batchCount: number
}

export function safeNewWalletBirthdayHeight(chainTipHeight: unknown): number | null {
  if (
    typeof chainTipHeight !== 'number' ||
    !Number.isSafeInteger(chainTipHeight) ||
    chainTipHeight <= 0
  ) {
    return null
  }
  return Math.max(1, chainTipHeight - ZCASH_NEW_WALLET_REORG_BUFFER)
}

export function syncBatchSize(remainingRange: number): number {
  if (remainingRange > 50_000) return SYNC_BATCH_MAX
  if (remainingRange > 10_000) return Math.min(SYNC_BATCH_MAX, SYNC_BATCH_MID)
  if (remainingRange <= 1_000) return Math.min(SYNC_BATCH_MIN, 100)
  return SYNC_BATCH_MIN
}

export function syncBaseHeight(fullyScanned: number, birthday: number): number {
  return fullyScanned > birthday ? fullyScanned : birthday
}

export function initialDisplayHeight(
  fullyScanned: number,
  birthday: number,
  latestHeight: number
): number {
  const syncBase = syncBaseHeight(fullyScanned, birthday)
  const initialHeight = fullyScanned || birthday
  const displayed = Math.max(0, Math.min(initialHeight, latestHeight) - syncBase)
  return Math.min(syncBase + displayed, latestHeight)
}

export function syncPercent(
  displayHeight: number,
  syncBase: number,
  latestHeight: number,
  caughtUp: boolean
): number {
  if (caughtUp) return 100
  const totalRange = latestHeight - syncBase
  if (totalRange <= 0) return 0
  const displayScanned = Math.max(0, displayHeight - syncBase)
  return Math.min(99, Math.max(0, Math.round((displayScanned / totalRange) * 100)))
}

export function formatSyncHeight(height: number): string {
  return height > 0 ? height.toLocaleString('en-US') : '—'
}

export function formatSyncEta(ms: number): string {
  const totalSeconds = Math.ceil(ms / 1000)
  if (totalSeconds < 60) return '<1 min'
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.ceil((totalSeconds % 3600) / 60)
  if (hours > 0) return `~${hours}h ${minutes}m`
  return `~${minutes} min`
}

export function isNearChainTip(scannedHeight: number, tipHeight: number): boolean {
  if (tipHeight <= 0) return false
  return tipHeight - scannedHeight <= SILENT_SYNC_THRESHOLD_BLOCKS
}

export function readBatchRange(bytes: Uint8Array): { rangeStart: number; rangeEnd: number } | null {
  if (bytes.byteLength < 8) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const rangeStart = view.getUint32(0, true)
  const rangeEnd = view.getUint32(4, true)
  if (rangeEnd < rangeStart) return null
  return { rangeStart, rangeEnd }
}

export function advanceDisplayHeight(input: {
  syncBase: number
  latestHeight: number
  previousHeight: number
  displayedScannedBlocks: number
  rangeStart: number
  rangeEnd: number
}): { displayHeight: number; displayedScannedBlocks: number } {
  const batchRangeBlocks = Math.max(
    0,
    Math.min(input.rangeEnd, input.latestHeight) - Math.max(input.rangeStart, input.syncBase)
  )
  const totalRange = Math.max(0, input.latestHeight - input.syncBase)
  const displayedScannedBlocks = Math.min(totalRange, input.displayedScannedBlocks + batchRangeBlocks)
  const displayHeight = Math.max(
    input.previousHeight,
    Math.min(input.syncBase + displayedScannedBlocks, input.latestHeight, input.rangeEnd)
  )
  return { displayHeight, displayedScannedBlocks }
}

export function noteEtaSample(tracker: EtaTracker, displayDelta: number, batchMs: number): void {
  tracker.batchCount += 1
  if (displayDelta > 0 && batchMs >= MIN_BATCH_MS_FOR_ETA) {
    tracker.elapsedMs += batchMs
    tracker.scannedBlocks += displayDelta
  }
}

export function estimateEtaMs(tracker: EtaTracker, remainingBlocks: number, hasMore: boolean): number | null {
  if (!hasMore || tracker.scannedBlocks <= 0 || tracker.batchCount < 2 || tracker.elapsedMs <= 0) return null
  const blocksPerMs = tracker.scannedBlocks / tracker.elapsedMs
  if (blocksPerMs <= 0) return null
  return Math.round(Math.max(0, remainingBlocks) / blocksPerMs)
}

export function emptyEtaTracker(): EtaTracker {
  return { elapsedMs: 0, scannedBlocks: 0, batchCount: 0 }
}
