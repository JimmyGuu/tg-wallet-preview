import {
  advanceDisplayHeight,
  estimateEtaMs,
  formatSyncEta,
  initialDisplayHeight,
  noteEtaSample,
  readBatchRange,
  syncBaseHeight,
  syncBatchSize,
  syncPercent,
  emptyEtaTracker,
  safeNewWalletBirthdayHeight,
} from './sync-progress'

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: ${String(actual)} !== ${String(expected)}`)
  }
}

const birthday = 3_610_586
const fullyScanned = birthday - 1
const tip = 4_684_013
const display = 4_310_305
const base = syncBaseHeight(fullyScanned, birthday)

assertEqual(base, birthday, 'sync base is the birthday while fully scanned is still the prior block')
assertEqual(initialDisplayHeight(fullyScanned, birthday, tip), birthday, 'first displayed height is the birthday')
assertEqual(syncPercent(display, base, tip, false), 65, 'screenshot progress')
assertEqual(syncPercent(display, base, tip, true), 100, 'caught up progress')
assertEqual(syncBatchSize(tip - birthday), 5_000, 'historical batch size')
assertEqual(syncBatchSize(20_000), 5_000, 'mid-range batch size')
assertEqual(syncBatchSize(10_000), 1_000, 'near-tip batch size')
assertEqual(syncBatchSize(1_000), 100, 'tail batch size')

const advanced = advanceDisplayHeight({
  syncBase: birthday,
  latestHeight: tip,
  previousHeight: birthday,
  displayedScannedBlocks: 0,
  rangeStart: birthday,
  rangeEnd: birthday + 5_000,
})
assertEqual(advanced.displayHeight, birthday + 5_000, 'batch range advances the displayed height')
assertEqual(advanced.displayedScannedBlocks, 5_000, 'displayed block count')

const rangeBytes = new Uint8Array(8)
const rangeView = new DataView(rangeBytes.buffer)
rangeView.setUint32(0, birthday, true)
rangeView.setUint32(4, birthday + 5_000, true)
const range = readBatchRange(rangeBytes)
if (!range) throw new Error('batch range was not readable')
assertEqual(range.rangeStart, birthday, 'range start')
assertEqual(range.rangeEnd, birthday + 5_000, 'range end')
assertEqual(readBatchRange(new Uint8Array(4)), null, 'short journal')

const eta = emptyEtaTracker()
noteEtaSample(eta, 10_000, 5_000)
assertEqual(estimateEtaMs(eta, 840_000, true), null, 'eta waits for a second batch')
noteEtaSample(eta, 10_000, 5_000)
assertEqual(estimateEtaMs(eta, 840_000, true), 420_000, 'eta from two measured batches')
assertEqual(formatSyncEta(14 * 60 * 1000), '~14 min', 'minute eta')
assertEqual(formatSyncEta(3_600_000 + 120_000), '~1h 2m', 'hour eta')
assertEqual(formatSyncEta(1_000), '<1 min', 'sub-minute eta')

assertEqual(safeNewWalletBirthdayHeight(3_410_000), 3_409_900, 'new account birthday is 100 below the tip')
assertEqual(safeNewWalletBirthdayHeight(50), 1, 'birthday stays at block 1 inside the reorg window')
assertEqual(safeNewWalletBirthdayHeight('3410000'), null, 'non-numeric tip is unusable')
assertEqual(safeNewWalletBirthdayHeight(0), null, 'zero tip is unusable')
assertEqual(safeNewWalletBirthdayHeight(1.5), null, 'fractional tip is unusable')

console.log('sync-progress checks passed')
