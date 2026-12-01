// 与扩展 SecureStorage 使用同一套参数：PBKDF2 100000 次 SHA-256，AES-GCM。
// 密码只留在当次页面会话，这里只保存密文和失败次数。

export const PASSWORD_MIN_LENGTH = 8
export const PASSWORD_MAX_LENGTH = 64

const PBKDF2_ITERATIONS = 100_000
const LOGIN_ATTEMPTS_KEY = 'tg-zcash-login-attempts'
const MAX_ATTEMPTS = 5
const LOCKOUT_DURATION_MS = 5 * 60 * 1000

export type PasswordStrength = 'Too Weak' | 'Weak' | 'Medium' | 'Strong'

export type StoredSeed = {
  encryptedData: string
  salt: string
  iv: string
}

export type LoginAttemptState = {
  failedCount: number
  remainingAttempts: number
  isLocked: boolean
  lockRemainingMs: number
}

type StoredAttempts = {
  failedCount: number
  lastFailedAt: number
  lockedUntil: number
}

export function getPasswordCharacterCount(password: string): number {
  return Array.from(password).length
}

export function getNewPasswordValidationError(password: string): string | null {
  const length = getPasswordCharacterCount(password)
  if (length < PASSWORD_MIN_LENGTH) {
    return `Password must be at least ${PASSWORD_MIN_LENGTH} characters`
  }
  if (length > PASSWORD_MAX_LENGTH) {
    return `Password must be no more than ${PASSWORD_MAX_LENGTH} characters`
  }
  if (/^\s+$/u.test(password)) return 'Password cannot contain only whitespace'
  return null
}

export function isNewPasswordValid(password: string): boolean {
  return getNewPasswordValidationError(password) === null
}

export function getPasswordStrength(password: string): { strength: PasswordStrength; score: number } {
  let score = 0
  const passwordLength = getPasswordCharacterCount(password)
  if (passwordLength >= PASSWORD_MIN_LENGTH) score += 1
  if (passwordLength >= PASSWORD_MIN_LENGTH + 4) score += 1
  if (/[a-z]/.test(password) && /[A-Z]/.test(password)) score += 1
  if (/\d/.test(password)) score += 1
  if (/[!@#$%^&*(),.?":{}|<>]/.test(password)) score += 1
  const strength: PasswordStrength =
    score <= 1 ? 'Too Weak' : score === 2 ? 'Weak' : score === 3 ? 'Medium' : 'Strong'
  return { strength, score }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

async function deriveKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const passwordKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  )
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    passwordKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

export async function encryptSeedPhrase(phrase: string, password: string): Promise<StoredSeed> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveKey(password, salt)
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    new TextEncoder().encode(JSON.stringify({ seedPhrase: phrase }))
  )
  return {
    encryptedData: bytesToBase64(new Uint8Array(encrypted)),
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
  }
}

export async function decryptSeedPhrase(stored: StoredSeed, password: string): Promise<string> {
  const salt = base64ToBytes(stored.salt)
  const iv = base64ToBytes(stored.iv)
  const encrypted = base64ToBytes(stored.encryptedData)
  if (salt.length !== 16 || iv.length !== 12 || encrypted.length < 16) {
    throw new Error('Wallet access data is damaged. Restore from your secret phrase.')
  }
  const key = await deriveKey(password, salt)
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    encrypted as BufferSource
  )
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(plain))
  } catch {
    throw new Error('Wallet access data is damaged. Restore from your secret phrase.')
  }
  const phrase =
    typeof parsed === 'object' && parsed !== null && 'seedPhrase' in parsed ? parsed.seedPhrase : null
  if (typeof phrase !== 'string' || !phrase.trim()) {
    throw new Error('Wallet access data is damaged. Restore from your secret phrase.')
  }
  return phrase
}

export function isWrongPassword(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'OperationError'
}

function emptyAttempts(): LoginAttemptState {
  return { failedCount: 0, remainingAttempts: MAX_ATTEMPTS, isLocked: false, lockRemainingMs: 0 }
}

function readAttempts(): StoredAttempts | null {
  try {
    const raw = localStorage.getItem(LOGIN_ATTEMPTS_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as StoredAttempts
    if (
      typeof parsed?.failedCount !== 'number' ||
      typeof parsed.lastFailedAt !== 'number' ||
      typeof parsed.lockedUntil !== 'number'
    ) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

export function resetLoginAttempts(): void {
  try {
    localStorage.removeItem(LOGIN_ATTEMPTS_KEY)
  } catch {
    // 记录写不进去时，下次读取仍按未锁定处理。
  }
}

export function getLoginAttempts(now = Date.now()): LoginAttemptState {
  const data = readAttempts()
  if (!data) return emptyAttempts()
  const isLocked = data.lockedUntil > now
  if (!isLocked && data.lockedUntil > 0) {
    resetLoginAttempts()
    return emptyAttempts()
  }
  return {
    failedCount: data.failedCount,
    remainingAttempts: Math.max(0, MAX_ATTEMPTS - data.failedCount),
    isLocked,
    lockRemainingMs: isLocked ? data.lockedUntil - now : 0,
  }
}

export function recordFailedAttempt(now = Date.now()): LoginAttemptState {
  const data = readAttempts() ?? { failedCount: 0, lastFailedAt: 0, lockedUntil: 0 }
  data.failedCount += 1
  data.lastFailedAt = now
  if (data.failedCount >= MAX_ATTEMPTS) data.lockedUntil = now + LOCKOUT_DURATION_MS
  try {
    localStorage.setItem(LOGIN_ATTEMPTS_KEY, JSON.stringify(data))
  } catch {
    // 页面仍展示这次失败，即使计数没写进本地存储。
  }
  const isLocked = data.lockedUntil > now
  return {
    failedCount: data.failedCount,
    remainingAttempts: Math.max(0, MAX_ATTEMPTS - data.failedCount),
    isLocked,
    lockRemainingMs: isLocked ? data.lockedUntil - now : 0,
  }
}

export function unlockFailureMessage(state: LoginAttemptState): string {
  if (state.isLocked) return 'Too many failed attempts. Account temporarily locked.'
  if (state.remainingAttempts <= 2) {
    return `Incorrect password. ${state.remainingAttempts} attempts remaining.`
  }
  return 'Incorrect password'
}
