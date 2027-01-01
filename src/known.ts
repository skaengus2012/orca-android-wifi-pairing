// adb connects by itself to every phone in adb_known_hosts.pb, even seconds after `adb disconnect`,
// and has no command to leave one out. So a phone that is switched off is taken out of that file,
// and put back when it is switched on. adb reads the file again each time it finds a phone.
//
// The file is a protobuf: repeated { string guid = 1 } = 1. Anything else in it is refused, not rewritten.
import { chmod, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'

export function parseKnown(bytes: Uint8Array): string[] {
  const guids: string[] = []
  let at = 0
  const field = (end: number) => {
    if (bytes[at++] !== 0x0a) throw new Error('Unexpected adb_known_hosts.pb')
    let length = 0
    for (let shift = 0; ; shift += 7) {
      const byte = bytes[at++]
      if (byte === undefined || shift > 21) throw new Error('Unexpected adb_known_hosts.pb')
      length |= (byte & 127) << shift
      if (byte < 128) break
    }
    if (at + length > end) throw new Error('Unexpected adb_known_hosts.pb')
    return at + length
  }
  while (at < bytes.length) {
    const end = field(bytes.length)
    if (field(end) !== end) throw new Error('Unexpected adb_known_hosts.pb')
    guids.push(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(at, end)))
    at = end
  }
  return guids
}

export function formatKnown(guids: string[]): Uint8Array {
  const field = (body: number[]) => {
    const head = [0x0a]
    let length = body.length
    for (; length > 127; length >>= 7) head.push((length & 127) | 128)
    return [...head, length, ...body]
  }
  return Uint8Array.from(guids.flatMap((guid) => field(field([...new TextEncoder().encode(guid)]))))
}

export async function readKnown(path: string): Promise<string[]> {
  try {
    return parseKnown(await readFile(path))
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return []
    throw error
  }
}

let last: Promise<void> = Promise.resolve()
/** Adds or removes phones, leaving the others and the file's permissions as they are. One at a time. */
export function setKnown(path: string, guids: string[], on: boolean): Promise<void> {
  const mine = last.then(() => write(path, guids, on))
  last = mine.catch(() => {})
  return mine
}

async function write(path: string, guids: string[], on: boolean): Promise<void> {
  const before = await readKnown(path)
  const after = on ? [...new Set([...before, ...guids])] : before.filter((guid) => !guids.includes(guid))
  if (after.length === before.length) return
  const mode = await stat(path).then((s) => s.mode & 0o777, () => 0o600)
  const next = `${path}.orca-${process.pid}`
  try {
    await writeFile(next, formatKnown(after), { mode })
    await chmod(next, mode)
    await rename(next, path)
  } catch (error) {
    await unlink(next).catch(() => {})
    throw error
  }
}
