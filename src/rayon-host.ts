// 这份 WASM 的扫描跑在 Rayon 上。workerHelpers 必须由页面创建：
// 钱包 Worker 里再 new Worker() 在 Telegram 的 WKWebView 里不可用。
// 转交 MessagePort 时，WKWebView 的 event.ports 是空的，页面收不到创建请求。
// 控制消息改走钱包 Worker 已经能到达页面的 postMessage。

export const SCAN_THREADS_FAILED = 'Scan threads did not start.'
export const SCAN_THREAD_TIMEOUT_MS = 15_000
export const SCAN_THREAD_CAP = 4
export const RAYON_KIND = 'rayon'
export const RAYON_REPLY_KIND = 'rayon-reply'

export function scanThreadCount(hardwareConcurrency: number | undefined): number {
  if (typeof hardwareConcurrency !== 'number' || !Number.isFinite(hardwareConcurrency)) return SCAN_THREAD_CAP
  const cores = Math.floor(hardwareConcurrency)
  if (cores <= 0) return SCAN_THREAD_CAP
  return Math.min(SCAN_THREAD_CAP, cores)
}

export function scanThreadError(reason?: string): string {
  const detail = reason?.replace(/\s+/g, ' ').trim()
  if (!detail || detail === SCAN_THREADS_FAILED) return SCAN_THREADS_FAILED
  if (detail.startsWith(SCAN_THREADS_FAILED)) return detail.slice(0, 600)
  return `${SCAN_THREADS_FAILED} ${detail}`.slice(0, 600)
}

type ThreadType = 'classic' | 'module'

export type RayonCommand =
  | { kind: 'spawn'; id: number; url: string; type: ThreadType }
  | { kind: 'post'; id: number; data: unknown }
  | { kind: 'terminate'; id: number }
  | { kind: 'release' }

export type RayonReply =
  | { kind: 'child'; id: number; data: unknown }
  | { kind: 'spawn-error'; id: number; reason: string }

export type RayonCommandMessage = { kind: typeof RAYON_KIND; command: RayonCommand }
export type RayonReplyMessage = { kind: typeof RAYON_REPLY_KIND; reply: RayonReply }

export function isRayonCommandMessage(message: unknown): message is RayonCommandMessage {
  return !!message && typeof message === 'object' && 'kind' in message && message.kind === RAYON_KIND && 'command' in message
}

export function isRayonReplyMessage(message: unknown): message is RayonReplyMessage {
  return (
    !!message && typeof message === 'object' && 'kind' in message && message.kind === RAYON_REPLY_KIND && 'reply' in message
  )
}

export interface ScanThread {
  postMessage(message: unknown): void
  terminate(): void
  onmessage: ((event: MessageEvent) => void) | null
  onerror: ((event: Event) => void) | null
}

export type ThreadSpawner = (url: string, type: ThreadType) => ScanThread

function spawnBrowserThread(url: string, type: ThreadType): ScanThread {
  return new Worker(url, { type }) as unknown as ScanThread
}

function commandId(value: unknown): number | null {
  if (!value || typeof value !== 'object' || !('id' in value)) return null
  const id = value.id
  return typeof id === 'number' && Number.isSafeInteger(id) ? id : null
}

function errorReason(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim()
  if (typeof err === 'string' && err.trim()) return err.trim()
  return 'Unexpected error'
}

function workerEventReason(event: Event): string {
  const message = 'message' in event && typeof event.message === 'string' ? event.message.trim() : ''
  return message || 'Scan worker failed'
}

export class RayonHost {
  private readonly threads = new Map<number, ScanThread>()
  private readonly spawn: ThreadSpawner
  private replyToWorker: (message: RayonReply) => void = () => {}

  constructor(spawn: ThreadSpawner = spawnBrowserThread) {
    this.spawn = spawn
  }

  setReply(reply: (message: RayonReply) => void): void {
    this.replyToWorker = reply
  }

  handle(command: RayonCommand): void {
    this.onCommand(command)
  }

  dispose(): void {
    this.terminateThreads()
  }

  private terminateThreads(): void {
    for (const thread of this.threads.values()) {
      thread.onmessage = null
      thread.onerror = null
      thread.terminate()
    }
    this.threads.clear()
  }

  private reply(message: RayonReply): void {
    this.replyToWorker(message)
  }

  private fail(id: number, thread: ScanThread | undefined, reason: string): void {
    if (thread) {
      thread.onmessage = null
      thread.onerror = null
      thread.terminate()
      this.threads.delete(id)
    }
    this.reply({ kind: 'spawn-error', id, reason: reason.trim() || 'Scan worker failed' })
  }

  private onCommand(command: RayonCommand): void {
    if (!command || typeof command !== 'object' || !('kind' in command)) return
    if (command.kind === 'release') {
      this.terminateThreads()
      return
    }
    const id = commandId(command)
    if (id === null) return
    if (command.kind === 'terminate') {
      const thread = this.threads.get(id)
      if (thread) {
        thread.onmessage = null
        thread.onerror = null
        thread.terminate()
      }
      this.threads.delete(id)
      return
    }
    if (command.kind === 'spawn') {
      if (typeof command.url !== 'string' || command.url.length === 0) {
        this.fail(id, undefined, 'Missing scan worker URL')
        return
      }
      const type = command.type === 'module' ? 'module' : 'classic'
      let thread: ScanThread
      try {
        thread = this.spawn(command.url, type)
      } catch (err) {
        this.fail(id, undefined, errorReason(err))
        return
      }
      // 必须留住 Worker 对象，否则共享内存的扫描线程会被回收。
      this.threads.set(id, thread)
      let ready = false
      thread.onmessage = event => {
        ready = true
        this.reply({ kind: 'child', id, data: event.data })
      }
      thread.onerror = event => {
        if (ready) return
        this.fail(id, thread, workerEventReason(event))
      }
      return
    }
    if (command.kind === 'post') {
      const thread = this.threads.get(id)
      if (!thread) {
        this.fail(id, undefined, 'Scan worker is not running')
        return
      }
      try {
        // Module 和 shared Memory 放在消息体里克隆，不能放进 transfer list。
        thread.postMessage(command.data)
      } catch (err) {
        this.fail(id, thread, errorReason(err))
      }
    }
  }
}

class SpawnedScanWorker {
  onmessage: ((event: MessageEvent) => void) | null = null
  private readonly id: number
  private readonly listeners = new Set<EventListener>()
  private readonly post: (command: RayonCommand) => void
  private readonly facades: Map<number, SpawnedScanWorker>

  constructor(
    post: (command: RayonCommand) => void,
    facades: Map<number, SpawnedScanWorker>,
    url: string | URL,
    options: WorkerOptions | undefined,
    id: number
  ) {
    this.post = post
    this.facades = facades
    this.id = id
    this.facades.set(id, this)
    const type: ThreadType = options?.type === 'module' ? 'module' : 'classic'
    this.post({
      kind: 'spawn',
      id,
      url: url instanceof URL ? url.href : String(url),
      type,
    })
  }

  postMessage(message: unknown, _transfer?: Transferable[] | StructuredSerializeOptions): void {
    // 忽略 transfer。把 WebAssembly.Module / shared Memory 放进 transfer list
    // 会在到达页面前就被拆掉，子线程拿不到同一块扫描内存。
    this.post({ kind: 'post', id: this.id, data: message })
  }

  terminate(): void {
    this.facades.delete(this.id)
    this.post({ kind: 'terminate', id: this.id })
  }

  addEventListener(type: string, listener: EventListener): void {
    if (type !== 'message' || typeof listener !== 'function') return
    this.listeners.add(listener)
  }

  removeEventListener(type: string, listener: EventListener): void {
    if (type !== 'message' || typeof listener !== 'function') return
    this.listeners.delete(listener)
  }

  emit(data: unknown): void {
    const event = new MessageEvent('message', { data })
    for (const listener of this.listeners) listener(event)
    this.onmessage?.(event)
  }
}

export type RayonBridge = {
  receive(reply: RayonReply): void
  setSpawnErrorHandler(handler: ((reason: string) => void) | null): void
  releaseThreads(): void
}

// 替换当前 Worker 全局里的构造函数，让 startWorkers 仍调用 new Worker()，
// 但真正的模块 Worker 由页面创建。命令通过调用方的 post 发到页面。
export function installPageSpawnedWorkers(post: (command: RayonCommand) => void): RayonBridge {
  const facades = new Map<number, SpawnedScanWorker>()
  let nextId = 1
  let onSpawnError: ((reason: string) => void) | null = null

  class PageSpawnedWorker extends SpawnedScanWorker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(post, facades, url, options, nextId++)
    }
  }

  globalThis.Worker = PageSpawnedWorker as unknown as typeof Worker
  return {
    receive(reply) {
      if (!reply || typeof reply !== 'object') return
      if (reply.kind === 'child') {
        facades.get(reply.id)?.emit(reply.data)
        return
      }
      if (reply.kind === 'spawn-error') onSpawnError?.(reply.reason)
    },
    setSpawnErrorHandler(handler) {
      onSpawnError = handler
    },
    releaseThreads() {
      post({ kind: 'release' })
    },
  }
}
