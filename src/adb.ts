import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

export type Phone = { id: string; model: string; state: string; usb: boolean; wifi: boolean; serials: string[] }
export type Service = { name: string; type: 'pairing' | 'connect'; address: string }
export type PairResult = { ok: true; guid: string | null } | { ok: false; reason: 'code' | 'unreachable' | 'other'; message: string }

export function findAdb(configured: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb'
  if (configured.trim()) {
    const path = configured.trim().replace(/^~(?=[/\\])/, homedir())
    return existsSync(path) ? path : null
  }
  const sdks = [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    join(homedir(), 'Library/Android/sdk'),
    join(homedir(), 'Android/Sdk'),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Android/Sdk')
  ]
  const candidates = [
    ...sdks.filter((sdk): sdk is string => !!sdk).map((sdk) => join(sdk, 'platform-tools', exe)),
    ...(env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, exe)),
    '/opt/homebrew/bin/adb',
    '/usr/local/bin/adb'
  ]
  return candidates.find((path) => existsSync(path)) ?? null
}

/**
 * Runs adb to its end. A failure is an answer too: adb explains itself on either stream. Node's own
 * message is never passed on, as it repeats the whole command. `input` is for what must not be an
 * argument, since any program on this computer can read those.
 */
export function run(adb: string, args: string[], timeout: number, input?: string): Promise<{ ok: boolean; text: string }> {
  return new Promise((resolve) => {
    const child = execFile(adb, args, { timeout }, (error, stdout, stderr) => {
      const said = `${stdout}${stderr}`.trim()
      if (!error) resolve({ ok: true, text: said })
      else if (error.killed) resolve({ ok: false, text: `${said}\nadb timed out`.trim() })
      else resolve({ ok: false, text: said || `adb failed (${error.code ?? error.signal ?? 'unknown'})` })
    })
    if (input === undefined) return
    // adb may end without reading it.
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

/** The hardware serial inside an mDNS name such as `adb-SERIAL-x1Y2z3`. */
export const serialOf = (name: string) => /^adb-(.+)-[^-]+$/.exec(name)?.[1] ?? null

/** The mDNS name in the serial of a paired phone, such as `adb-SERIAL-x1Y2z3._adb-tls-connect._tcp`. */
export const guidOf = (serial: string) => /^(.+)\._adb-tls-connect\./.exec(serial)?.[1].replace(/ \(\d+\)$/, '') ?? null

/**
 * Phones in `adb devices -l` output. One phone on USB and Wi-Fi is one entry; emulators are left out.
 * `owner` names the phone at an address, as `host:port` does not say.
 */
export function parsePhones(text: string, owner: (address: string) => string | undefined = () => undefined): Phone[] {
  const phones = new Map<string, Phone>()
  for (const line of text.split('\n')) {
    const match = /^(\S+(?: \(\d+\)\S*)?)\s+(\S+)(.*)$/.exec(line.trim())
    if (!match || match[1].startsWith('emulator-')) continue
    const [, serial, state, rest] = match
    const guid = guidOf(serial)
    const wifi = guid !== null || /:\d+$/.test(serial)
    const id = (guid && serialOf(guid)) ?? owner(serial) ?? serial
    const model = /\bmodel:(\S+)/.exec(rest)?.[1].replaceAll('_', ' ')
    const phone = phones.get(id) ?? { id, model: id, state, usb: false, wifi: false, serials: [] }
    if (model) phone.model = model
    if (state === 'device') phone.state = state
    // Only a connection that works counts as one.
    if (state === 'device') phone[wifi ? 'wifi' : 'usb'] = true
    phone.serials.push(serial)
    phones.set(id, phone)
  }
  return [...phones.values()]
}

/** Splits what the adb server sends on a change: frames of a 4-digit hex byte length and that many bytes. */
export function splitFrames(buffer: Buffer): { frames: Buffer[]; rest: Buffer } {
  const frames: Buffer[] = []
  let at = 0
  while (buffer.length - at >= 4) {
    const head = buffer.toString('latin1', at, at + 4)
    if (!/^[0-9a-f]{4}$/i.test(head)) throw new Error('Unexpected adb output')
    const length = parseInt(head, 16)
    if (buffer.length - at - 4 < length) break
    frames.push(buffer.subarray(at + 4, at + 4 + length))
    at += 4 + length
  }
  return { frames, rest: buffer.subarray(at) }
}

/** `adb mdns services`: name, type and address, by tabs. A phone found at two addresses is listed once. */
export function parseServices(text: string): Service[] {
  const found = new Map<string, Service>()
  for (const line of text.split('\n')) {
    const match = /^(.+?)\s+_adb-tls-(pairing|connect)\._tcp\.?\s+(\S+:\d+)\s*$/.exec(line)
    if (!match) continue
    const service = { name: match[1], type: match[2] as Service['type'], address: match[3] }
    const key = `${service.type} ${service.name}`
    if (!found.has(key)) found.set(key, service)
  }
  return [...found.values()]
}

/** `host:port`, checked because it becomes an argument of adb. */
export const isAddress = (text: string) => {
  const port = /^(?:[A-Za-z0-9][A-Za-z0-9.-]*|\[[0-9A-Fa-f:.%a-z]+\]):(\d{1,5})$/.exec(text)?.[1]
  return port !== undefined && Number(port) > 0 && Number(port) < 65536
}

/** adb's exit code has not always told a failed pairing, its words do. */
export function parsePair(output: string): PairResult {
  const text = output.replace(/^Enter pairing code: */, '')
  if (/Successfully paired to/.test(text)) return { ok: true, guid: /\[guid=([^\]]+)\]/.exec(text)?.[1] ?? null }
  if (/Wrong password/i.test(text)) return { ok: false, reason: 'code', message: text }
  if (/protocol fault|Unable to start pairing client|No route to host|refused|timed out/i.test(text)) {
    return { ok: false, reason: 'unreachable', message: text }
  }
  return { ok: false, reason: 'other', message: text }
}

/** The phone's own address on Wi-Fi, from `ip route`. Mobile data has one too, which is no use here. */
export const parseWifiIp = (text: string) => /\bdev (?:wlan|swlan)\d* .*\bsrc (\d+\.\d+\.\d+\.\d+)/.exec(text)?.[1] ?? null

/** `adb connect` reports a failure with exit code 0. */
export const isConnected = (text: string) => /^(already )?connected to /m.test(text)
