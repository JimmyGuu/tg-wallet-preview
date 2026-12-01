import {
  SCAN_THREAD_CAP,
  SCAN_THREADS_FAILED,
  type ScanThread,
  RayonHost,
  installPageSpawnedWorkers,
  scanThreadCount,
  scanThreadError,
  type RayonCommand,
  type RayonReply,
} from './rayon-host'

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) throw new Error(`${label}: ${String(actual)} !== ${String(expected)}`)
}

function assert(condition: unknown, label: string): void {
  if (!condition) throw new Error(label)
}

function wait(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 20))
}

assertEqual(scanThreadCount(undefined), SCAN_THREAD_CAP, 'missing cores')
assertEqual(scanThreadCount(Number.NaN), SCAN_THREAD_CAP, 'invalid cores')
assertEqual(scanThreadCount(0), SCAN_THREAD_CAP, 'zero cores')
assertEqual(scanThreadCount(1), 1, 'one core')
assertEqual(scanThreadCount(2.9), 2, 'fractional cores')
assertEqual(scanThreadCount(8), SCAN_THREAD_CAP, 'capped cores')
assertEqual(SCAN_THREADS_FAILED, 'Scan threads did not start.', 'failure text')
assertEqual(scanThreadError(), SCAN_THREADS_FAILED, 'empty reason')
assertEqual(scanThreadError('DataCloneError'), 'Scan threads did not start. DataCloneError', 'reason prefix')
assertEqual(
  scanThreadError('Scan threads did not start. Timed out'),
  'Scan threads did not start. Timed out',
  'no double prefix'
)

class FakeThread implements ScanThread {
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  readonly posted: unknown[] = []
  terminated = false

  url: string
  type: 'classic' | 'module'

  constructor(url: string, type: 'classic' | 'module') {
    this.url = url
    this.type = type
  }

  postMessage(message: unknown): void {
    if (message && typeof message === 'object' && 'clone' in message && message.clone === 'fail') {
      throw new Error('DataCloneError')
    }
    this.posted.push(message)
  }

  terminate(): void {
    this.terminated = true
  }

  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent)
  }
}

const threads: FakeThread[] = []
const commands: RayonCommand[] = []
const replies: RayonReply[] = []
const host = new RayonHost((url, type) => {
  if (url.includes('bad')) throw new Error('blocked')
  const thread = new FakeThread(url, type)
  threads.push(thread)
  return thread
})
const bridge = installPageSpawnedWorkers(command => {
  commands.push(command)
  host.handle(command)
})
host.setReply(reply => {
  replies.push(reply)
  bridge.receive(reply)
})

let spawnFailed = false
const spawnReasons: string[] = []
bridge.setSpawnErrorHandler(reason => {
  spawnFailed = true
  spawnReasons.push(reason)
})

const helperUrl = 'https://wallet.test/assets/workerHelpers.js'
const SpawnedWorker = globalThis.Worker
const helper = new SpawnedWorker(helperUrl, { type: 'module' })
let ready: unknown
helper.addEventListener('message', event => {
  const data = (event as { data?: unknown }).data
  if (data && typeof data === 'object' && 'type' in data && data.type === 'wasm_bindgen_worker_ready') {
    ready = data
  }
})
helper.postMessage({ type: 'wasm_bindgen_worker_init', token: 7 })

await wait()
assertEqual(threads.length, 1, 'page creates one scan thread')
assertEqual(threads[0]?.url, helperUrl, 'helper url')
assertEqual(threads[0]?.type, 'module', 'module worker')
assertEqual(threads[0]?.terminated, false, 'thread stays alive')
assertEqual(commands[0]?.kind, 'spawn', 'spawn goes through the page channel')
assertEqual(
  (threads[0]?.posted[0] as { type?: string; token?: number } | undefined)?.type,
  'wasm_bindgen_worker_init',
  'init message'
)
assertEqual((threads[0]?.posted[0] as { token?: number } | undefined)?.token, 7, 'init payload')
assertEqual(replies.length, 0, 'init payload is not transferred as a reply')

threads[0]?.emit({ type: 'wasm_bindgen_worker_ready' })
await wait()
assertEqual((ready as { type?: string } | undefined)?.type, 'wasm_bindgen_worker_ready', 'ready forwarded')
assertEqual(replies[0]?.kind, 'child', 'ready reply')

bridge.releaseThreads()
await wait()
assertEqual(threads[0]?.terminated, true, 'release terminates the thread')
assertEqual(commands.at(-1)?.kind, 'release', 'release command')

spawnFailed = false
new SpawnedWorker('https://wallet.test/bad.js', { type: 'module' })
await wait()
assert(spawnFailed, 'constructor failure is reported')
assertEqual(spawnReasons.at(-1), 'blocked', 'constructor failure reason')
assertEqual(threads.length, 1, 'failed constructor does not keep a thread')

spawnFailed = false
new SpawnedWorker(helperUrl, { type: 'module' })
const errorThread = threads.at(-1)
const errorEvent = new Event('error')
Object.defineProperty(errorEvent, 'message', { value: 'module worker blocked' })
errorThread?.onerror?.(errorEvent)
await wait()
assert(spawnFailed, 'worker error is reported')
assertEqual(spawnReasons.at(-1), 'module worker blocked', 'worker error reason')
assertEqual(errorThread?.terminated, true, 'worker error terminates the thread')

spawnFailed = false
const cloneHelper = new SpawnedWorker(helperUrl, { type: 'module' })
const cloneThread = threads.at(-1)
cloneHelper.postMessage({ type: 'wasm_bindgen_worker_init', clone: 'fail' })
await wait()
assert(spawnFailed, 'clone failure is reported')
assertEqual(spawnReasons.at(-1), 'DataCloneError', 'clone failure reason')
assertEqual(cloneThread?.terminated, true, 'clone failure terminates the thread')

host.dispose()
assertEqual(threads[0]?.terminated, true, 'dispose terminates scan threads')
