/**
 * GDPR-compliant IP address anonymization
 *
 * Truncates the last octet of IPv4 addresses and the last 80 bits of IPv6 addresses.
 * The anonymized IP still provides rough uniqueness for visitor counting
 * without being personally identifiable.
 */
export function anonymizeIp(ip: string): string {
  if (!ip) return ''

  // IPv4: "192.168.1.42" → "192.168.1.0"
  if (ip.includes('.') && !ip.includes(':')) {
    const parts = ip.split('.')
    if (parts.length === 4) {
      parts[3] = '0'
      return parts.join('.')
    }
    return ip
  }

  // IPv4-mapped IPv6: "::ffff:192.168.1.42" → "::ffff:192.168.1.0"
  if (ip.toLowerCase().startsWith('::ffff:') && ip.includes('.')) {
    return ip.substring(0, 7) + anonymizeIp(ip.substring(7))
  }

  // IPv6: keep the /48 prefix and zero the last 80 bits, expanding "::" first
  // "2001:0db8:85a3:0000:0000:8a2e:0370:7334" → "2001:0db8:85a3:0:0:0:0:0"
  const halves = ip.split('%')[0].split('::')
  if (halves.length > 2) return ip
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves[1] ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 2 ? missing < 1 : missing !== 0) return ip
  const groups = [...head, ...new Array<string>(Math.max(missing, 0)).fill('0'), ...tail]
  return `${groups.slice(0, 3).join(':')}:0:0:0:0:0`
}
