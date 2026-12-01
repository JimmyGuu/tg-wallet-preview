export type FundingSource = 'shielded' | 'transparent'

export type NetworkMode = 'testnet' | 'mainnet'
export type WasmNetwork = 'test' | 'main'

export type BirthdaySpec =
  | { kind: 'tip' }
  | { kind: 'height'; height: number }
  | { kind: 'date'; unixSeconds: number }

export type WalletNetworkContext = {
  wasmNetwork: WasmNetwork
  lightwalletdUrl: string
  compactBlockCdn: { baseUrl: string } | null
  saplingHeight: number
}

export type NetworkConfig = WalletNetworkContext & {
  mode: NetworkMode
  label: string
}

export const NETWORKS: Record<NetworkMode, NetworkConfig> = {
  testnet: {
    mode: 'testnet',
    label: 'Zcash testnet',
    wasmNetwork: 'test',
    lightwalletdUrl: 'https://zcash-wallet-grpc-testnet.deltarpc.com',
    compactBlockCdn: null,
    saplingHeight: 280_000,
  },
  mainnet: {
    mode: 'mainnet',
    label: 'Zcash mainnet',
    wasmNetwork: 'main',
    lightwalletdUrl: 'https://zcashwebrpcsg.deltarpc.com',
    compactBlockCdn: { baseUrl: 'https://zcashblocks.deltarpc.com/compact-blocks/v1' },
    saplingHeight: 419_200,
  },
}

export type Snapshot = {
  accountId: number | null
  birthdayHeight: number | null
  requestedTip: number | null
  unifiedAddress: string | null
  transparentAddress: string | null
  chainTip: number | null
  scannedHeight: number | null
  shieldedZats: string | null
  transparentZats: string | null
  shieldedZec: string | null
  transparentZec: string | null
}

export type DerivedAddresses = {
  shield: string
  transparent: string
}

export type WasmStatus = {
  kind: 'wasm-status'
  loaded: boolean
  integrityOk: boolean
  byteLength: number | null
  crossOriginIsolated: boolean
  threads: number | null
  threadDetail: 'pool' | 'single' | 'pool-failed'
  error: string | null
}

export type SyncProgress = {
  kind: 'sync-progress'
  phase: 'setup' | 'batch' | 'done'
  batch: number
  processed: boolean
  capped: boolean
  currentHeight: number
  latestHeight: number
  percent: number
  etaMs: number | null
  showProgress: boolean
  snapshot: Snapshot
}

export type SyncCheckpoint = {
  kind: 'sync-checkpoint'
  dbBytes: ArrayBuffer
}

export type WalletPayload = {
  snapshot: Snapshot
  saveError: string | null
  dbBytes?: ArrayBuffer
}

export type SyncPayload = WalletPayload & {
  batches: number
  caughtUp: boolean
  capped: boolean
}

export type SendPayload = WalletPayload & {
  outcome: 'submitted' | 'not submitted'
  txid: string | null
  detail: string
}

export type EstimatePayload = {
  feeZats: string
  feeZec: string
}

export type WorkerCall =
  | { op: 'generate' }
  | { op: 'validate'; phrase: string }
  | { op: 'derive'; phrase: string; wasmNetwork: WasmNetwork }
  | { op: 'open'; dbBytes: ArrayBuffer | null; network: WalletNetworkContext }
  | { op: 'create'; phrase: string; birthday: BirthdaySpec; network: WalletNetworkContext }
  | { op: 'sync' }
  | { op: 'estimate'; to: string; amount: string; funding: FundingSource }
  | { op: 'send'; phrase: string; to: string; amount: string; funding: FundingSource }

export type WorkerRequest = WorkerCall & { id: number }

export type ResultMessage = {
  kind: 'result'
  id: number
  ok: boolean
  error?: string
  data?: unknown
}

export type WorkerMessage = WasmStatus | SyncProgress | SyncCheckpoint | ResultMessage
