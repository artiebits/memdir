/**
 * Lightweight secret detection to stop accidental persistence of credentials,
 * API keys, private keys, or payment card numbers into MEMORY.md.
 */

const SECRET_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "private key", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: "OpenAI API key", pattern: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: "Anthropic API key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { label: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { label: "AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "GitHub token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: "Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/ },
  { label: "JWT token", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  {
    label: "credential assignment",
    pattern: /\b(?:password|passwd|api[_-]?key|secret[_-]?key|access[_-]?token)\s*[:=]\s*['"]?[^\s'"]{8,}/i,
  },
]

function hasLuhnCardNumber(text: string): boolean {
  const candidates = text.match(/\b(?:\d[ -]*?){13,19}\b/g)
  if (!candidates) return false
  for (const raw of candidates) {
    const digits = raw.replace(/\D/g, "")
    if (digits.length < 13 || digits.length > 19) continue
    let sum = 0
    let alt = false
    for (let i = digits.length - 1; i >= 0; i--) {
      let n = digits.charCodeAt(i) - 48
      if (alt) {
        n *= 2
        if (n > 9) n -= 9
      }
      sum += n
      alt = !alt
    }
    if (sum % 10 === 0) return true
  }
  return false
}

/** Return a human-readable reason if `text` looks like a secret, otherwise null. */
export function detectSecret(
  text: string,
  knownSecrets: readonly string[] = [],
): string | null {
  if (!text) return null
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 8 && text.includes(secret)) {
      return "known secret"
    }
  }
  for (const { label, pattern } of SECRET_PATTERNS) {
    if (pattern.test(text)) return label
  }
  if (hasLuhnCardNumber(text)) return "payment card number"
  return null
}
