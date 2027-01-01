// Pairs phones with adb for the sidebar panel. The panel keeps one `wifi.watch` waiting; LEASE_MS
// after the last one ends, the device watch and the search for phones stop, or only listen for a moment
// longer where that starts nothing. The adb server is left running.
import { spawn, type ChildProcess } from 'node:child_process'
import { randomInt } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { homedir } from 'node:os'
import { join as joinPath } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  findAdb, guidOf, isAddress, isConnected, parsePair, parsePhones, parseServices, parseWifiIp, run, serialOf, splitFrames,
  type Phone, type Service
} from './adb'
import { readKnown, setKnown } from './known'
import { serverAddress, watchServices } from './mdns'
import { qrPath } from './qr'
import { delays, retrackDelay } from './timing'

const LEASE_MS = 1_500
/** Longest a quiet watch waits. Orca may not say that a panel closed, so this is what notices it. */
const HOLD_MS = 4_000
/**
 * The adb server says when a phone appears. One that cannot is asked: often while the person is likely
 * waiting for a phone, which is for FAST_FOR_MS after they opened or used the panel, and else rarely.
 */
const FAST_MS = 1_000
const SLOW_MS = 5_000
const FAST_FOR_MS = 2 * 60_000
/** How long the watch for phones has to answer before adb is asked as well, which also says why none can be found. */
const PROMPT_MS = 300
/** adb connects by itself after pairing. Help it after the first, give up waiting after the second. */
const HELP_MS = 3_000
const GIVE_UP_MS = 15_000
const PAIR_TIMEOUT_MS = 30_000
/** Android 11: the first with wireless debugging, so the first that can be paired. */
const PAIRING_SDK = 30
/** A phone stops announcing itself for some seconds after a disconnect. */
const FIND_MS = 9_000
const TCP_PORT = 5555
/** adb on the phone restarts to listen on Wi-Fi, which takes a few seconds. */
const TCP_TRIES = 8

/** What is remembered of a phone that was on Wi-Fi: its mDNS names if paired, or its address if not. */
type Saved = {
  model: string
  guids: string[]
  address: string | null
  /** What the phone calls itself, where that is not its serial on USB. */
  serialno?: string
}
export type Row = {
  id: string
  model: string
  /** adb's word for a phone on USB that is not ready, such as `unauthorized`. */
  state: string
  usb: boolean
  wifi: boolean
  /** Can be switched on and off: it was on Wi-Fi before. */
  saved: boolean
  /** Too old to pair: can go from USB to Wi-Fi. */
  legacy: boolean
  busy: boolean
  /** adb has not said yet whether it is connected. */
  checking: boolean
  /** adb was made to listen on its Wi-Fi, and cannot be told to stop now: no connection. */
  open: boolean
  /** Not paired and its port is closed: only USB brings it back to Wi-Fi. */
  needsUsb: boolean
  /** `missing`: not on this network, or wireless debugging is off. `replug`: needs USB again. `port`: its port could not be closed. */
  problem: 'missing' | 'replug' | 'port' | 'no-wifi' | 'failed' | null
  message: string
}

export type Attempt = {
  via: 'qr' | 'code'
  /** `paired` is paired without a connection yet. */
  state: 'pairing' | 'connecting' | 'connected' | 'paired' | 'failed'
  reason: 'code' | 'unreachable' | 'other' | null
  message: string
  model: string
}
export type State = {
  rev: number
  adb: boolean
  /** Why phones cannot be listed or found, in adb's words. */
  error: string
  phones: Row[]
  /** Phones now showing a pairing code. */
  offers: { name: string; address: string; model: string }[]
  qr: { size: number; path: string }
  attempt: Attempt | null
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const random = (length: number) => Array.from({ length }, () => LETTERS[randomInt(LETTERS.length)]).join('')
/** What the QR code asks the phone for: a pairing service of this name, with this password. */
function newTicket() {
  const name = `studio-${random(10)}`
  const password = random(12)
  return { name, password, qr: qrPath(`WIFI:T:ADB;S:${name};P:${password};;`) }
}

let stop = () => {}

export default function activate(orca: OrcaWorkerApi): void {
  let rev = Date.now()
  let phones: Phone[] = []
  let services: Service[] = []
  let trackError = ''
  let lookupError = ''
  let ticket = newTicket()
  let attempt: Attempt | null = null
  /** The pairing that waits for its connection. */
  let joining: { guid: string; since: number; helped: boolean } | null = null

  let active = false
  /** The panel is closed, but both watches are left to listen in case it is opened again. */
  let resting = false
  let tracker: ChildProcess | null = null
  /** Tells one opening of the panel from the next, for what was still under way. */
  let session = 0
  /** Ends the watch for phones on the network; null without one. */
  let unwatch: (() => void) | null = null
  /** The watch has answered, so nothing has to be looked up. */
  let told = false
  /** False once the server has shown that it cannot, until the panel is opened again. */
  let canWatch = true
  let rewatch: NodeJS.Timeout | undefined
  /** adb has listed its devices, or failed to, since the panel opened. Until then nothing is known of them. */
  let heard = false
  let lookup: NodeJS.Timeout | undefined
  let looking = false
  let fastUntil = 0
  let retrack: NodeJS.Timeout | undefined
  /** How often the device watch ended since it last held for a while, or the person used the panel. */
  let failures = 0
  let tending: NodeJS.Timeout | undefined
  let lease: NodeJS.Timeout | undefined
  const waiting = new Set<() => void>()

  let saved: Record<string, Saved> = {}
  const loaded = orca.storage.get('phones').then((value) => {
    saved = (value as Record<string, Saved> | null) ?? {}
  })
  /** Android API levels, asked once per phone on USB. */
  const sdks = new Map<string, number>()
  const busy = new Set<string>()
  const problems = new Map<string, { problem: Row['problem']; message: string }>()
  /** Where adb keeps the phones it knows. Older adb does not say, and uses the default. */
  let known: Promise<string> | null = null
  const knownPath = (adb: string) =>
    (known ??= run(adb, ['server-status'], 5_000).then(
      ({ text }) => /^known_hosts_path: "(.+)"$/m.exec(text)?.[1] ?? joinPath(homedir(), '.android', 'adb_known_hosts.pb')
    ))

  function changed() {
    rev++
    for (const answer of [...waiting]) answer()
  }

  const adbPath = async () => findAdb(String((await orca.settings.get('adbPath')) ?? ''))

  const modelOf = (name: string) => {
    const serial = serialOf(name)
    return phones.find((phone) => phone.id === serial)?.model ?? (serial && saved[serial]?.model) ?? serial ?? name
  }
  const savedAt = (address: string) => Object.keys(saved).find((id) => saved[id].address === address)

  /**
   * Who is at each connected `host:port`, by the phone's own word; null until it has answered. An
   * address is no proof: the router may have given it to another phone since.
   */
  const names = new Map<string, string | null>()
  const ownerOf = (address: string) => names.get(address) ?? undefined
  async function identify(adb: string, address: string): Promise<string | null> {
    const { ok, text } = await run(adb, ['-s', address, 'shell', 'getprop ro.serialno'], 5_000)
    if (!ok) return null
    return Object.keys(saved).find((id) => saved[id].serialno === text) ?? (text || address)
  }
  function identifyAll(adb: string, text: string) {
    const addresses = new Set([...text.matchAll(/^(\S+:\d+)\s+device\b/gm)].map((match) => match[1]))
    for (const address of names.keys()) if (!addresses.has(address)) names.delete(address)
    for (const address of addresses) {
      if (names.has(address)) continue
      names.set(address, null)
      void identify(adb, address).then((id) => {
        if (names.get(address) !== null) return
        // No answer: ask again with the next change of the list.
        if (id === null) return names.delete(address)
        names.set(address, id)
        setPhones(adb, listed)
        changed()
      })
    }
  }
  /** Connects to an address, and only to the phone that is meant to be there. */
  async function connectTo(adb: string, id: string, address: string): Promise<{ ok: boolean; text: string }> {
    const { text } = await run(adb, ['connect', address], 10_000)
    if (!isConnected(text)) return { ok: false, text }
    const found = await identify(adb, address)
    if (found === id) return { ok: true, text }
    await run(adb, ['disconnect', address], 10_000)
    return { ok: false, text: found ? `Another phone is at ${address}` : `The phone at ${address} did not answer` }
  }

  function save(id: string, next: Saved) {
    if (JSON.stringify(saved[id]) === JSON.stringify(next)) return
    saved[id] = next
    void orca.storage.set('phones', saved).catch((error) => orca.log(`Could not save phones: ${error}`))
  }
  /** The last device list, as adb gave it. */
  let listed = ''
  function setPhones(adb: string, text: string) {
    listed = text
    identifyAll(adb, text)
    phones = parsePhones(text, ownerOf)
    for (const phone of phones) {
      // Not yet known who it is.
      if (names.get(phone.id) === null) continue
      if (phone.wifi) {
        const guids = phone.serials.map(guidOf).filter((guid) => guid !== null)
        const address = phone.serials.find((serial) => /:\d+$/.test(serial))
        const old = saved[phone.id]
        save(phone.id, {
          ...old,
          model: phone.model,
          guids: [...new Set([...(old?.guids ?? []), ...guids])],
          address: address ?? old?.address ?? null
        })
        problems.delete(phone.id)
      } else if (phone.usb && !sdks.has(phone.id)) {
        sdks.set(phone.id, PAIRING_SDK)
        void run(adb, ['-s', phone.id, 'shell', 'getprop ro.build.version.sdk'], 5_000).then(({ ok, text }) => {
          if (!ok || !Number(text)) return sdks.delete(phone.id)
          sdks.set(phone.id, Number(text))
          changed()
        })
      }
    }
  }
  /** Phones paired before, here or in Android Studio, as adb remembers them. */
  async function loadKnown(adb: string) {
    const guids = await readKnown(await knownPath(adb)).catch((error) => (orca.log(String(error)), []))
    for (const guid of guids) {
      const id = serialOf(guid) ?? guid
      const old = saved[id]
      if (!old?.guids.includes(guid)) save(id, { ...old, model: old?.model ?? id, guids: [...(old?.guids ?? []), guid], address: old?.address ?? null })
    }
    changed()
  }
  function rows(): Row[] {
    const row = (id: string, phone?: Phone): Row => ({
      id,
      model: phone && phone.model !== id ? phone.model : (saved[id]?.model ?? id),
      state: phone?.state ?? '',
      usb: phone?.usb ?? false,
      wifi: phone?.wifi ?? false,
      saved: id in saved,
      legacy: !!phone?.usb && !phone.wifi && (sdks.get(id) ?? PAIRING_SDK) < PAIRING_SDK,
      busy: busy.has(id),
      checking: active && !heard,
      open: !!saved[id]?.address?.endsWith(`:${TCP_PORT}`) && !phone?.wifi && !phone?.usb,
      needsUsb: id in saved && !phone?.wifi && !saved[id].guids.length && !saved[id].address,
      problem: problems.get(id)?.problem ?? null,
      message: problems.get(id)?.message ?? ''
    })
    const ids = new Set(phones.map((phone) => phone.id))
    return [...phones.map((phone) => row(phone.id, phone)), ...Object.keys(saved).filter((id) => !ids.has(id)).map((id) => row(id))]
  }

  /** Runs one change of a phone's connection at a time, and keeps what went wrong for its row. */
  async function change(id: string, work: () => Promise<{ problem: Row['problem']; message?: string } | null>) {
    if (busy.has(id)) return
    busy.add(id)
    problems.delete(id)
    changed()
    let result
    try {
      result = await work()
    } catch (error) {
      result = { problem: 'failed' as const, message: error instanceof Error ? error.message : String(error) }
    }
    busy.delete(id)
    if (result) problems.set(id, { problem: result.problem, message: result.message ?? '' })
    changed()
  }

  async function connect(adb: string, id: string) {
    const phone = saved[id]
    if (!phone) return null
    await setKnown(await knownPath(adb), phone.guids, true)
    hurry(adb)
    // adb may also connect by itself, now that it knows the phone again.
    const online = () => phones.some((p) => p.id === id && p.wifi)
    let message = ''
    if (phone.guids.length) {
      for (const end = Date.now() + FIND_MS; Date.now() < end; await sleep(500)) {
        if (online()) return null
        const service = services.find((s) => s.type === 'connect' && phone.guids.includes(s.name))
        if (!service) continue
        message = (await run(adb, ['connect', `${service.name}._adb-tls-connect._tcp`], 10_000)).text
        if (isConnected(message)) return null
      }
    }
    if (phone.address && !online()) {
      if ((await connectTo(adb, id, phone.address)).ok) return null
      if (!phone.guids.length) return { problem: 'replug' as const }
    }
    if (online()) return null
    return message ? { problem: 'failed' as const, message } : { problem: 'missing' as const }
  }

  /** Resolves once adb no longer lists the phone on Wi-Fi; until then it would be remembered again. */
  async function gone(id: string): Promise<boolean> {
    for (const end = Date.now() + 3_000; phones.some((phone) => phone.id === id && phone.wifi); await sleep(100)) {
      if (Date.now() > end) return false
    }
    return true
  }

  async function disconnect(adb: string, id: string) {
    await setKnown(await knownPath(adb), saved[id]?.guids ?? [], false)
    const phone = phones.find((phone) => phone.id === id)
    // Closes the port that `tcpip` opened, which would stay open until the phone restarts. A paired
    // phone has no such port, and its serial is a name.
    const address = saved[id]?.address
    const tcp = address?.endsWith(`:${TCP_PORT}`) && phone ? (phone.serials.find((s) => s === address) ?? (phone.usb ? id : null)) : null
    const closed = tcp ? (await run(adb, ['-s', tcp, 'usb'], 10_000)).ok : null
    for (const serial of (phone?.serials ?? []).filter((serial) => guidOf(serial) || /:\d+$/.test(serial))) {
      const { ok, text } = await run(adb, ['disconnect', serial], 10_000)
      if (!ok && !/no such device/.test(text)) return { problem: 'failed' as const, message: text }
    }
    if (!(await gone(id))) return { problem: 'failed' as const, message: '' }
    if (closed === false) return { problem: 'port' as const }
    if (closed) save(id, { ...saved[id], address: null })
    return null
  }

  /** Takes a phone off the list. It has to be paired again to come back. */
  async function remove(adb: string, id: string) {
    // With its port still open the phone stays listed, to say so; removing it again then works.
    const problem = await disconnect(adb, id)
    if (problem) return problem
    delete saved[id]
    await orca.storage.set('phones', saved)
    return null
  }

  /** Android 10 and older: has adb on the phone listen on Wi-Fi, until the phone restarts. */
  async function moveToWifi(adb: string, id: string) {
    const ip = parseWifiIp((await run(adb, ['-s', id, 'shell', 'ip route'], 10_000)).text)
    if (!ip) return { problem: 'no-wifi' as const }
    const address = `${ip}:${TCP_PORT}`
    const model = phones.find((phone) => phone.id === id)?.model ?? id
    const serialno = (await run(adb, ['-s', id, 'shell', 'getprop ro.serialno'], 5_000)).text
    const listen = await run(adb, ['-s', id, 'tcpip', String(TCP_PORT)], 15_000)
    if (!listen.ok) return { problem: 'failed' as const, message: listen.text }
    // Another phone had this address before.
    const old = savedAt(address)
    if (old && old !== id) save(old, { ...saved[old], address: null })
    save(id, { model, guids: saved[id]?.guids ?? [], address, ...(serialno && serialno !== id ? { serialno } : {}) })
    let message = ''
    for (let i = 0; i < TCP_TRIES; i++) {
      await sleep(1_000)
      const { ok, text } = await connectTo(adb, id, address)
      if (ok) return null
      message = text
    }
    return { problem: 'failed' as const, message }
  }

  function track(adb: string) {
    clearTimeout(retrack)
    retrack = undefined
    if (!active || tracker) return
    const child = spawn(adb, ['track-devices', '-l'], { stdio: ['ignore', 'pipe', 'pipe'] })
    tracker = child
    let buffer: Buffer = Buffer.alloc(0)
    let errors = ''
    let listedAt = 0
    child.stdout.on('data', (chunk: Buffer) => {
      if (tracker !== child) return
      try {
        const { frames, rest } = splitFrames(Buffer.concat([buffer, chunk]))
        buffer = rest
        if (!frames.length) return
        // To tell who is there takes adb, and nobody is looking.
        if (resting) return stop()
        trackError = ''
        listedAt ||= Date.now()
        heard = true
        // The server is there, perhaps again.
        watchNetwork(adb)
        setPhones(adb, frames[frames.length - 1].toString('utf8'))
        join(adb)
        changed()
      } catch (error) {
        errors = String(error)
        child.kill()
      }
    })
    child.stderr.on('data', (chunk) => (errors = (errors + chunk).slice(-500)))
    const ended = () => {
      if (tracker !== child) return
      // As after `adb kill-server`.
      tracker = null
      if (resting) return stop()
      // One list is no proof: two versions of adb that stop each other's server give one each time.
      if (listedAt && Date.now() - listedAt >= delays.retrackMax) failures = 0
      retrack = setTimeout(() => track(adb), retrackDelay(failures++))
      const error = errors.trim() || 'adb track-devices ended'
      const same = heard && !phones.length && error === trackError
      phones = []
      trackError = error
      heard = true
      if (!same) changed()
    }
    child.on('error', (error) => {
      errors = error.message
      ended()
    })
    child.on('close', ended)
  }

  function setServices(adb: string, next: Service[], error: string) {
    // adb answers again, so do not wait any longer. Only then: it may answer this while the watch keeps ending.
    if (lookupError && !error && retrack) track(adb)
    if (JSON.stringify(next) !== JSON.stringify(services) || error !== lookupError) {
      services = next
      lookupError = error
      changed()
    }
    scan(adb)
    join(adb)
  }

  /** Pairs the phone that scanned the QR code. */
  function scan(adb: string) {
    const scanned = services.find((service) => service.type === 'pairing' && service.name === ticket.name)
    if (scanned && attempt?.state !== 'pairing') void pair(adb, 'qr', scanned.address, ticket.password)
  }

  function watchNetwork(adb: string) {
    const server = serverAddress()
    if (!active || unwatch || !canWatch || !server) return
    clearTimeout(rewatch)
    unwatch = watchServices(
      server,
      (next) => {
        told = true
        clearTimeout(lookup)
        setServices(adb, next, '')
      },
      (able) => {
        unwatch = null
        told = false
        if (resting) return stop()
        canWatch = able
        // The device list may not change for a long time, so do not wait for it.
        if (able) rewatch = setTimeout(() => watchNetwork(adb), delays.rewatch)
        void look(adb)
      }
    )
  }

  const pace = () =>
    Date.now() < fastUntil || busy.size > 0 || attempt?.state === 'pairing' || attempt?.state === 'connecting' ? FAST_MS : SLOW_MS

  async function look(adb: string) {
    clearTimeout(lookup)
    if (looking || !active) return
    looking = true
    const mine = session
    const { ok, text } = await run(adb, ['mdns', 'services'], 5_000)
    looking = false
    if (!active) return
    // The panel was closed and opened again meanwhile.
    if (mine !== session) return void look(adb)
    // What the server has told is newer than this.
    if (told) return
    setServices(adb, ok ? parseServices(text) : [], ok ? '' : text)
    clearTimeout(lookup)
    lookup = setTimeout(() => void look(adb), pace())
  }

  /** Looks now, and often for a while. */
  function hurry(adb: string) {
    fastUntil = Date.now() + FAST_FOR_MS
    failures = 0
    if (retrack) track(adb)
    if (active && !told) void look(adb)
  }

  async function pair(adb: string, via: Attempt['via'], address: string, secret: string) {
    const mine: Attempt = { via, state: 'pairing', reason: null, message: '', model: '' }
    attempt = mine
    joining = null
    changed()
    const result = parsePair((await run(adb, ['pair', address], PAIR_TIMEOUT_MS, `${secret}\n`)).text)
    // A code works once, so the next phone, or the next try, gets another.
    if (via === 'qr') ticket = newTicket()
    // Another phone may have scanned the QR code meanwhile.
    setTimeout(() => active && scan(adb))
    if (attempt !== mine) return changed()
    if (!result.ok) {
      Object.assign(mine, { state: 'failed', reason: result.reason, message: result.message })
    } else if (!result.guid) {
      mine.state = 'paired'
    } else {
      mine.state = 'connecting'
      mine.model = modelOf(result.guid)
      joining = { guid: result.guid, since: Date.now(), helped: false }
      tend(adb)
    }
    changed()
  }

  /** Lets time pass for `join`, which otherwise hears only of changes. */
  function tend(adb: string) {
    clearTimeout(tending)
    if (!active || !joining) return
    join(adb)
    if (joining && attempt?.state !== 'paired') tending = setTimeout(() => tend(adb), 1_000)
  }

  /** Follows a paired phone until adb is connected to it. */
  function join(adb: string) {
    if (!joining || !attempt) return
    const { guid, since } = joining
    const service = services.find((s) => s.type === 'connect' && s.name === guid)
    const phone = phones.find(
      (p) => p.wifi && p.serials.some((s) => s.startsWith(`${guid}.`) || s.startsWith(`${guid} (`) || s === service?.address)
    )
    const waited = Date.now() - since
    if (phone) {
      attempt.state = 'connected'
      attempt.model = phone.model
      joining = null
      changed()
    } else if (waited > GIVE_UP_MS) {
      // Still watched: the phone may yet appear.
      if (attempt.state === 'paired') return
      attempt.state = 'paired'
      changed()
    } else if (waited > HELP_MS && service && !joining.helped) {
      joining.helped = true
      void run(adb, ['connect', service.address], 10_000)
    }
  }

  async function start(adb: string) {
    active = true
    const mine = ++session
    canWatch = true
    failures = 0
    fastUntil = Date.now() + FAST_FOR_MS
    // Otherwise the commands below race to start the server.
    await run(adb, ['start-server'], 15_000)
    if (!active || mine !== session) return
    track(adb)
    watchNetwork(adb)
    // Not needed if the watch answers in time. If it fails, that looks at once.
    if (unwatch) lookup = setTimeout(() => void look(adb), PROMPT_MS)
    else void look(adb)
    tend(adb)
    void loadKnown(adb)
  }

  // A QR code nobody could see any more should not work.
  const hideTicket = () => {
    if (attempt?.state !== 'pairing') ticket = newTicket()
    changed()
  }

  /** The panel is closed. Listening costs nothing, but starting adb would: where that may be needed, all stops. */
  function rest() {
    if (!told || !tracker || joining || busy.size > 0 || attempt?.state === 'pairing') return stop()
    resting = true
    lease = setTimeout(stop, delays.rest)
    hideTicket()
  }

  stop = () => {
    active = resting = false
    for (const timer of [lookup, lease, retrack, rewatch, tending]) clearTimeout(timer)
    retrack = undefined
    unwatch?.()
    unwatch = null
    told = heard = false
    const child = tracker
    tracker = null
    child?.kill()
    phones = []
    services = []
    trackError = lookupError = ''
    hideTicket()
  }
  orca.settings.onDidChange(() => {
    known = null
    stop()
  })

  orca.panels.handle('wifi.watch', async (raw, { signal }) => {
    const seen = (raw as { rev: number }).rev
    const [adb] = await Promise.all([adbPath(), loaded])
    if (signal.aborted) return null
    clearTimeout(lease)
    if (adb && !active) void start(adb)
    else if (adb && resting) {
      resting = false
      hurry(adb)
      // Android Studio may have paired a phone meanwhile.
      void loadKnown(adb)
    }
    if (rev === seen) {
      await new Promise<void>((resolve) => {
        const done = () => {
          waiting.delete(done)
          clearTimeout(timer)
          signal.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, HOLD_MS)
        waiting.add(done)
        signal.addEventListener('abort', done)
      })
    }
    clearTimeout(lease)
    if (waiting.size === 0) lease = setTimeout(rest, LEASE_MS)
    const state: State = {
      rev,
      adb: adb !== null,
      error: trackError || lookupError,
      phones: rows(),
      offers: services
        .filter((s) => s.type === 'pairing' && !s.name.startsWith('studio-'))
        .map(({ name, address }) => ({ name, address, model: modelOf(name) })),
      qr: ticket.qr,
      attempt
    }
    return state
  })

  orca.panels.handle('wifi.pair', async (raw) => {
    const { address, code } = raw as { address: string; code: string }
    if (!isAddress(address) || !/^\d{6}$/.test(code)) throw new Error('Expected host:port and a 6-digit code')
    const adb = await adbPath()
    if (adb && attempt?.state !== 'pairing') {
      void pair(adb, 'code', address, code)
      hurry(adb)
    }
    return null
  })

  orca.panels.handle('wifi.switch', async (raw) => {
    const { id, on } = raw as { id: string; on: boolean }
    const adb = await adbPath()
    if (adb) void change(id, () => (on ? connect(adb, id) : disconnect(adb, id)))
    return null
  })
  orca.panels.handle('wifi.remove', async (raw) => {
    const { id } = raw as { id: string }
    const adb = await adbPath()
    if (adb && id in saved) void change(id, () => remove(adb, id))
    return null
  })
  orca.panels.handle('wifi.fromUsb', async (raw) => {
    const { id } = raw as { id: string }
    const adb = await adbPath()
    if (adb && phones.some((phone) => phone.id === id && phone.usb)) void change(id, () => moveToWifi(adb, id))
    return null
  })

  /** The person is using the panel. */
  orca.panels.handle('wifi.used', async () => {
    const adb = await adbPath()
    if (adb) hurry(adb)
    return null
  })

  /** Forgets the last result, to pair another phone. */
  orca.panels.handle('wifi.reset', () => {
    if (attempt?.state !== 'pairing') {
      attempt = null
      joining = null
      changed()
    }
    return null
  })
}

export function deactivate(): void {
  stop()
}
