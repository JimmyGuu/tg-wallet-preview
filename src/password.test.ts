import {
  decryptSeedPhrase,
  encryptSeedPhrase,
  getNewPasswordValidationError,
  getPasswordCharacterCount,
  getPasswordStrength,
  isNewPasswordValid,
  isWrongPassword,
  unlockFailureMessage,
} from './password'

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) throw new Error(`${label}: ${String(actual)} !== ${String(expected)}`)
}

assertEqual(isNewPasswordValid('1234567'), false, 'seven characters')
assertEqual(getNewPasswordValidationError('1234567'), 'Password must be at least 8 characters', 'min length')
assertEqual(isNewPasswordValid('12345678'), true, 'eight characters')
assertEqual(isNewPasswordValid('a'.repeat(64)), true, '64 characters')
assertEqual(
  getNewPasswordValidationError('a'.repeat(65)),
  'Password must be no more than 64 characters',
  'max length'
)
assertEqual(getPasswordCharacterCount('🔐'.repeat(8)), 8, 'code points')
assertEqual(isNewPasswordValid('🔐'.repeat(8)), true, 'eight symbols')
assertEqual(isNewPasswordValid(' '.repeat(8)), false, 'whitespace only')
assertEqual(isNewPasswordValid('  pass  '), true, 'inner spaces stay')
assertEqual(getPasswordStrength('aa').strength, 'Too Weak', 'short strength')
assertEqual(getPasswordStrength('Correct-1-horse').strength, 'Strong', 'mixed strength')
assertEqual(
  unlockFailureMessage({ failedCount: 3, remainingAttempts: 2, isLocked: false, lockRemainingMs: 0 }),
  'Incorrect password. 2 attempts remaining.',
  'low attempts'
)
assertEqual(
  unlockFailureMessage({ failedCount: 5, remainingAttempts: 0, isLocked: true, lockRemainingMs: 1000 }),
  'Too many failed attempts. Account temporarily locked.',
  'lockout message'
)

const phrase = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const password = 'Correct-1-horse'
const stored = await encryptSeedPhrase(phrase, password)
assertEqual(await decryptSeedPhrase(stored, password), phrase, 'round trip')
try {
  await decryptSeedPhrase(stored, 'wrong-password')
  throw new Error('wrong password was accepted')
} catch (error) {
  if (!isWrongPassword(error)) throw error
}

console.log('password checks passed')
