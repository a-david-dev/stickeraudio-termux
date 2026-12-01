import { fetchLatestWaWebVersion } from '@whiskeysockets/baileys'

export async function findReplacementVersion(current, lookup = fetchLatestWaWebVersion) {
  try {
    const { version, isLatest } = await lookup({ signal: AbortSignal.timeout(8_000) })
    if (isLatest && Array.isArray(version) && version.length === 3
        && version.every((part) => Number.isSafeInteger(part) && part > 0)
        && version.some((part, index) => part !== current[index])) {
      return version
    }
  } catch {
    return undefined
  }
}
