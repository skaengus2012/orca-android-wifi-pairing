// Hears from the adb server when a phone appears on or leaves the network, so nobody has to ask.
// The server's `track-mdns-services` is not documented and has no command: it is asked for over the
// server's socket, and whatever is unexpected ends the watch, for the caller to look by itself.
import { connect } from 'node:net'
import { splitFrames, type Service } from './adb'

const SERVICE = 'host:track-mdns-services'
const ANSWER_MS = 3_000

/** Where adb's own client finds its server; null for a socket other than TCP. */
export function serverAddress(env: NodeJS.ProcessEnv = process.env): { host: string; port: number } | null {
  const port = (text: string | undefined) => (text && /^\d{1,5}$/.test(text) && Number(text) > 0 && Number(text) < 65536 ? Number(text) : null)
  if (env.ADB_SERVER_SOCKET) {
    const match = /^tcp:(?:(.+):)?(\d+)$/.exec(env.ADB_SERVER_SOCKET)
    const number = port(match?.[2])
    return number ? { host: match![1]?.replace(/^\[(.+)\]$/, '$1') ?? '127.0.0.1', port: number } : null
  }
  const number = env.ANDROID_ADB_SERVER_PORT ? port(env.ANDROID_ADB_SERVER_PORT) : 5037
  return number ? { host: env.ANDROID_ADB_SERVER_ADDRESS || '127.0.0.1', port: number } : null
}

type Field = { number: number; value: number | Buffer }
/** The fields of a protobuf message; fixed-size ones are skipped. */
function fields(bytes: Buffer): Field[] {
  const found: Field[] = []
  let at = 0
  const varint = () => {
    let value = 0
    for (let shift = 0; shift < 70; shift += 7) {
      if (at >= bytes.length) break
      const byte = bytes[at++]
      value += (byte & 127) * 2 ** shift
      if (byte < 128) return value
    }
    throw new Error('Unexpected mDNS message')
  }
  while (at < bytes.length) {
    const key = varint()
    const number = Math.floor(key / 8)
    const wire = key % 8
    if (wire === 0) found.push({ number, value: varint() })
    else if (wire === 1 || wire === 5) at += wire === 1 ? 8 : 4
    else if (wire === 2) {
      const end = varint() + at
      if (end > bytes.length) throw new Error('Unexpected mDNS message')
      found.push({ number, value: bytes.subarray(at, end) })
      at = end
    } else throw new Error('Unexpected mDNS message')
  }
  if (at > bytes.length) throw new Error('Unexpected mDNS message')
  return found
}

/**
 * The list is grouped by kind, and each entry holds its service in field 1. The kind is read from the
 * service's own type: { 1: name, 2: type, 4: IPv4, 6: port }.
 */
export function decodeServices(bytes: Buffer): Service[] {
  const services: Service[] = []
  for (const entry of fields(bytes)) {
    if (typeof entry.value === 'number') continue
    const body = fields(entry.value).find((field) => field.number === 1)?.value
    if (!Buffer.isBuffer(body)) throw new Error('Unexpected mDNS message')
    const inner = fields(body)
    const text = (number: number) => {
      const value = inner.find((field) => field.number === number)?.value
      return Buffer.isBuffer(value) ? value.toString('utf8') : ''
    }
    const name = text(1)
    const type = text(2)
    if (!name || !type.startsWith('_adb')) throw new Error('Unexpected mDNS message')
    const kind = /^_adb-tls-(pairing|connect)\._tcp\.?$/.exec(type)?.[1] as Service['type'] | undefined
    const ip = text(4)
    const port = inner.find((field) => field.number === 6)?.value
    // Without an IPv4 address yet, the phone is listed again once it has one.
    if (!kind || !ip) continue
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) || typeof port !== 'number' || port < 1 || port > 65535) {
      throw new Error('Unexpected mDNS message')
    }
    services.push({ name, type: kind, address: `${ip}:${port}` })
  }
  return services
}

/**
 * Calls `onServices` with each new list. `onEnd` is called once if that stops, `able` being false when
 * the server answered that it cannot do this, or something unexpected: asking it again is no use. It is
 * true when this try failed, as with a late answer or a lost connection. Returns what closes the watch,
 * silently.
 */
export function watchServices(
  server: { host: string; port: number },
  onServices: (services: Service[]) => void,
  onEnd: (able: boolean) => void
): () => void {
  let buffer: Buffer = Buffer.alloc(0)
  let accepted = false
  let over = false
  const socket = connect(server)
  const end = (able: boolean) => {
    if (over) return
    over = true
    clearTimeout(timer)
    socket.destroy()
    onEnd(able)
  }
  const timer = setTimeout(() => end(true), ANSWER_MS)
  socket.on('connect', () => socket.write(SERVICE.length.toString(16).padStart(4, '0') + SERVICE))
  socket.on('data', (chunk) => {
    if (over) return
    try {
      buffer = Buffer.concat([buffer, chunk])
      if (!accepted) {
        if (buffer.length < 4) return
        if (buffer.toString('latin1', 0, 4) !== 'OKAY') return end(false)
        accepted = true
        buffer = buffer.subarray(4)
      }
      const { frames, rest } = splitFrames(buffer)
      buffer = rest
      if (!frames.length) return
      const services = decodeServices(frames[frames.length - 1])
      // Only now: a server that accepts and then says nothing is not relied on.
      clearTimeout(timer)
      onServices(services)
    } catch {
      end(false)
    }
  })
  socket.on('error', () => end(true))
  socket.on('close', () => end(true))
  return () => {
    over = true
    clearTimeout(timer)
    socket.destroy()
  }
}
