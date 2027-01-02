import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { isAddress, isConnected, parsePair, parsePhones, parseServices, parseWifiIp, run } from './adb'
import { createServer, type Socket } from 'node:net'
import { decodeServices, serverAddress } from './mdns'
import { formatKnown, parseKnown, setKnown } from './known'
import { MAX_BYTES, qrModules } from './qr'
import { delays, retrackDelay } from './timing'
import * as main from './worker'
import type { State } from './worker'

// Never the real adb server: nothing listens here, so phones are looked up unless a test says otherwise.
delete process.env.ADB_SERVER_SOCKET
delete process.env.ANDROID_ADB_SERVER_ADDRESS
process.env.ANDROID_ADB_SERVER_PORT = '1'

const WIFI = 'adb-SERIAL1-abc._adb-tls-connect._tcp'

test('lists one phone on USB and Wi-Fi once', () => {
  const phones = parsePhones(
    `SERIAL1                device usb:1 model:Pixel_6 transport_id:1\n${WIFI} device model:Pixel_6 transport_id:2\n` +
      `emulator-5554 device model:sdk\nSERIAL2 unauthorized usb:2 transport_id:3\n`
  )
  assert.deepEqual(phones.map(({ id, model, state, usb, wifi }) => ({ id, model, state, usb, wifi })), [
    { id: 'SERIAL1', model: 'Pixel 6', state: 'device', usb: true, wifi: true },
    { id: 'SERIAL2', model: 'SERIAL2', state: 'unauthorized', usb: false, wifi: false }
  ])
})

test('reads mDNS services', () => {
  const text = 'List of discovered mdns services\nadb-A-b\t_adb-tls-pairing._tcp\t10.0.0.2:4000\nadb-A-b\t_adb-tls-pairing._tcp\t10.0.0.3:4000\nadb-A-b\t_adb-tls-connect._tcp.\t10.0.0.2:5000\n'
  assert.deepEqual(parseServices(text), [
    { name: 'adb-A-b', type: 'pairing', address: '10.0.0.2:4000' },
    { name: 'adb-A-b', type: 'connect', address: '10.0.0.2:5000' }
  ])
})

test('reads the result of pairing', () => {
  assert.deepEqual(parsePair('Successfully paired to 10.0.0.2:4000 [guid=adb-A-b]'), { ok: true, guid: 'adb-A-b' })
  const reason = (text: string) => (parsePair(text) as { reason: string }).reason
  assert.equal(reason('Failed: Wrong password or connection was dropped.'), 'code')
  assert.equal(reason("error: protocol fault (couldn't read status message): Undefined error: 0"), 'unreachable')
  assert.equal(reason('what'), 'other')
})

test('accepts only host:port', () => {
  for (const good of ['10.0.0.2:4000', 'phone.local:1', '[fe80::1]:4000']) assert.ok(isAddress(good), good)
  for (const bad of ['', '10.0.0.2', '-s:1', '10.0.0.2:0', '10.0.0.2:70000', 'a b:1']) assert.ok(!isAddress(bad), bad)
})

test('refuses text that does not fit the QR code', () => {
  assert.equal(qrModules('x'.repeat(MAX_BYTES)).length, 29)
  assert.throws(() => qrModules('x'.repeat(MAX_BYTES + 1)))
})

/** A stand-in adb whose phone is the files `services` and `devices`; `pair` prints the file `result`. */
function fakeAdb() {
  const dir = mkdtempSync(join(tmpdir(), 'pairing-'))
  const adb = join(dir, 'adb')
  writeFileSync(adb, `#!/bin/sh
D=${dir}
[ "$1" = mdns ] || echo "$*" >> $D/log
case "$1" in
  track-devices)
    [ ! -f $D/track-fails ] || { cat $D/track-fails >&2; exit 1; }
    echo $$ > $D/track
    printf 0000
    [ ! -f $D/track-ends ] || exit 0
    old=
    while sleep 0.05; do
      new=$(cat $D/devices 2>/dev/null)
      [ "$new" = "$old" ] && continue
      old=$new; printf '%04x%s\\n' $((\${#new} + 1)) "$new"
    done ;;
  start-server) while [ -f $D/starting ]; do sleep 0.05; done ;;
  server-status) echo "known_hosts_path: \\"$D/known\\"" ;;
  connect) echo "$2" >> $D/connects; cat $D/connect-result ;;
  disconnect) echo "$2" >> $D/disconnects ;;
  -s) echo "$2 $3 $4" >> $D/shells
    case "$3 $4" in
      'usb '*) [ ! -f $D/usb-fails ] || exit 1 ;;
      'shell getprop ro.serialno') cat $D/serialno ;;
      'shell getprop'*) cat $D/sdk ;;
      'shell ip route') echo '10.0.0.0/24 dev rmnet0 src 10.9.9.9'; echo '10.0.0.0/24 dev wlan0 proto kernel scope link src 10.0.0.7 ' ;;
    esac ;;
  mdns) echo >> $D/lookups; [ ! -f $D/mdns-fails ] || { cat $D/mdns-fails >&2; exit 1; }; cat $D/services 2>/dev/null; exit 0 ;;
  pair) read code; echo "$2 $code" > $D/paired; echo "$*" > $D/pair-args; printf 'Enter pairing code: '; cat $D/result ;;
esac
`)
  chmodSync(adb, 0o755)
  const path = (name: string) => join(dir, name)
  return {
    adb,
    write: (name: string, text: string) => writeFileSync(path(name), text),
    path,
    lookups: () => (existsSync(path('lookups')) ? readFileSync(path('lookups')).length : 0),
    read: (name: string) => (existsSync(path(name)) ? readFileSync(path(name), 'utf8').trim() : null)
  }
}

async function open(fake: ReturnType<typeof fakeAdb>, storage = {}) {
  const host = mockHost({ settings: { adbPath: fake.adb }, storage })
  const worker = await mountWorker(main, { host })
  let rev = 0
  /** Watches as the panel does, until a state passes. */
  const until = async (ready: (state: State) => unknown) => {
    for (let i = 0; i < 40; i++) {
      const state = (await worker.request('wifi.watch', { rev })) as unknown as State
      rev = state.rev
      if (ready(state)) return state
    }
    throw new Error('The state never came')
  }
  return { worker, until, host }
}

test('pairs by code, connects, and stops adb when the panel is gone', async () => {
  const fake = fakeAdb()
  fake.write('services', 'adb-SERIAL1-abc\t_adb-tls-pairing._tcp\t10.0.0.2:4000\n')
  fake.write('result', 'Successfully paired to 10.0.0.2:4000 [guid=adb-SERIAL1-abc]')
  const { worker, until } = await open(fake)
  const { offers } = await until((state) => state.offers.length)
  assert.deepEqual(offers, [{ name: 'adb-SERIAL1-abc', address: '10.0.0.2:4000', model: 'SERIAL1' }])

  await worker.request('wifi.pair', { address: offers[0].address, code: '123456' })
  await until((state) => state.attempt?.state === 'connecting')
  assert.equal(fake.read('paired'), '10.0.0.2:4000 123456')
  // Arguments are there for every program to see.
  assert.equal(fake.read('pair-args'), 'pair 10.0.0.2:4000')
  fake.write('devices', `${WIFI} device model:Pixel_6\n`)
  const done = await until((state) => state.attempt?.state === 'connected')
  assert.equal(done.attempt?.model, 'Pixel 6')

  const pid = Number(fake.read('track'))
  process.kill(pid, 0)
  await sleep(2_000)
  assert.throws(() => process.kill(pid, 0))
  await worker.deactivate()
})

test('pairs the phone that scanned the QR code, and then shows another code', async () => {
  const fake = fakeAdb()
  fake.write('result', 'Failed: Wrong password or connection was dropped.')
  const { worker, until } = await open(fake)
  const { qr } = await until((state) => state.adb)
  const text = readQr(qr)
  const [, name, password] = /^WIFI:T:ADB;S:(studio-\w{10});P:(\w{12});;$/.exec(text)!

  // Someone else's QR code, then ours.
  fake.write('services', 'studio-other\t_adb-tls-pairing._tcp\t10.0.0.9:1\n')
  await sleep(1_200)
  assert.equal(fake.read('paired'), null)
  fake.write('services', `${name}\t_adb-tls-pairing._tcp\t10.0.0.2:4000\n`)
  const failed = await until((state) => state.attempt?.state === 'failed')
  assert.equal(fake.read('paired'), `10.0.0.2:4000 ${password}`)
  assert.equal(failed.attempt?.reason, 'code')
  assert.deepEqual(failed.offers, [])
  assert.notEqual(failed.qr.path, qr.path)
  await worker.deactivate()
})

test('reads and writes the phones adb knows', async () => {
  const guids = ['adb-A-b', 'adb-C-d', 'x'.repeat(200)]
  assert.deepEqual(parseKnown(formatKnown(guids)), guids)
  assert.deepEqual([...formatKnown(['ab'])], [0x0a, 4, 0x0a, 2, 0x61, 0x62])
  for (const bad of [[1], [0x0a, 9, 0x0a, 1, 0x61], [0x0a, 5, 0x0a, 1, 0x61, 0x10, 1]]) assert.throws(() => parseKnown(Uint8Array.from(bad)))

  const path = join(mkdtempSync(join(tmpdir(), 'known-')), 'known')
  writeFileSync(path, formatKnown(['adb-A-b', 'adb-C-d']))
  chmodSync(path, 0o640)
  await setKnown(path, ['adb-A-b'], false)
  assert.deepEqual(parseKnown(readFileSync(path)), ['adb-C-d'])
  assert.equal(statSync(path).mode & 0o777, 0o640)
  await setKnown(path, ['adb-A-b'], true)
  assert.deepEqual(parseKnown(readFileSync(path)), ['adb-C-d', 'adb-A-b'])
  await Promise.all([setKnown(path, ['adb-E-f'], true), setKnown(path, ['adb-A-b'], false)])
  assert.deepEqual(parseKnown(readFileSync(path)), ['adb-C-d', 'adb-E-f'])
  // What it does not understand stays as it is.
  writeFileSync(path, 'other')
  await assert.rejects(setKnown(path, ['adb-A-b'], true))
  assert.equal(readFileSync(path, 'utf8'), 'other')
})

test('reads addresses and adb connect', () => {
  assert.equal(parseWifiIp('192.168.0.0/24 dev wlan1 proto kernel scope link src 192.168.0.10 '), '192.168.0.10')
  assert.equal(parseWifiIp('10.0.0.0/8 dev rmnet_data0 proto kernel scope link src 10.1.1.1'), null)
  assert.ok(isConnected('connected to 10.0.0.7:5555') && isConnected('already connected to 10.0.0.7:5555'))
  assert.ok(!isConnected("failed to connect to '10.0.0.7:5555': Connection refused"))
})

test('switches a paired phone off for good, and on again', async () => {
  const fake = fakeAdb()
  const known = () => parseKnown(readFileSync(fake.path('known')))
  writeFileSync(fake.path('known'), formatKnown(['adb-SERIAL1-abc', 'adb-SERIAL2-def']))
  fake.write('services', 'adb-SERIAL1-abc\t_adb-tls-connect._tcp\t10.0.0.2:5000\n')
  fake.write('devices', `${WIFI} device model:Pixel_6`)
  const { worker, until, host } = await open(fake)
  const first = (state: State) => state.phones.find((phone) => phone.id === 'SERIAL1')
  const { phones } = await until((state) => state.phones.length === 2 && first(state)?.wifi)
  assert.deepEqual(phones.map(({ id, model, wifi, saved }) => [id, model, wifi, saved]), [
    ['SERIAL1', 'Pixel 6', true, true], ['SERIAL2', 'SERIAL2', false, true]
  ])

  await worker.request('wifi.switch', { id: 'SERIAL1', on: false })
  await until((state) => first(state)?.busy)
  await sleep(300)
  fake.write('devices', '')
  await until((state) => !first(state)?.busy)
  assert.equal(fake.read('disconnects'), WIFI)
  assert.deepEqual(known(), ['adb-SERIAL2-def'])
  // A paired phone has no port to close.
  assert.deepEqual(goodbye(fake), [`disconnect ${WIFI}`])
  // Still listed, by the name it had.
  assert.equal(first(await until((state) => !first(state)?.wifi))?.model, 'Pixel 6')

  fake.write('connect-result', `connected to ${WIFI}`)
  await worker.request('wifi.switch', { id: 'SERIAL1', on: true })
  await until((state) => !first(state)?.busy)
  assert.equal(fake.read('connects'), WIFI)
  assert.deepEqual(known(), ['adb-SERIAL2-def', 'adb-SERIAL1-abc'])

  await worker.request('wifi.switch', { id: 'SERIAL2', on: true })
  await until((state) => state.phones.find((phone) => phone.id === 'SERIAL2')?.problem === 'missing')
  assert.deepEqual(Object.keys((host.data().storage as any).phones), ['SERIAL1', 'SERIAL2'])
  await worker.deactivate()
})

test('a failure never repeats the command', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-'))
  const script = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(dir, name), 0o755)
    return join(dir, name)
  }
  assert.deepEqual(await run(script('silent', 'exit 3'), ['pair', 'secret'], 5_000), { ok: false, text: 'adb failed (3)' })
  assert.deepEqual(await run(join(dir, 'none'), ['secret'], 5_000, 'x'), { ok: false, text: 'adb failed (ENOENT)' })
  const late = await run(script('slow', 'exec sleep 5'), ['secret'], 200)
  assert.deepEqual(late, { ok: false, text: 'adb timed out' })
  assert.equal((parsePair(late.text) as { reason: string }).reason, 'unreachable')
  assert.equal((parsePair('Enter pairing code: Failed: odd') as { message: string }).message, 'Failed: odd')
})

const OLD = { phones: { OLD1: { model: 'Galaxy S8', guids: [], address: '10.0.0.7:5555' } } }

test('does not take another phone at a remembered address for the saved one', async () => {
  const fake = fakeAdb()
  fake.write('serialno', 'STRANGER')
  fake.write('connect-result', 'connected to 10.0.0.7:5555')
  const { worker, until } = await open(fake, OLD)
  await until((state) => state.phones.length === 1)
  await worker.request('wifi.switch', { id: 'OLD1', on: true })
  await until((state) => state.phones[0].problem === 'replug')
  assert.equal(fake.read('disconnects'), '10.0.0.7:5555')
  // Connected by someone else, it is listed as itself.
  fake.write('devices', '10.0.0.7:5555 device model:Other')
  const { phones } = await until((state) => state.phones.some((phone) => phone.id === 'STRANGER'))
  assert.deepEqual(phones.map(({ id, model, wifi }) => [id, model, wifi]), [['STRANGER', 'Other', true], ['OLD1', 'Galaxy S8', false]])
  await worker.deactivate()
})

/** What was asked of the phone to let it go, in order. */
const goodbye = (fake: ReturnType<typeof fakeAdb>) => fake.read('log')!.split('\n').filter((line) => /usb$|^disconnect/.test(line))
const CLOSED = ['-s 10.0.0.7:5555 usb', 'disconnect 10.0.0.7:5555']

/** An old phone, connected over Wi-Fi, and then switched off or removed. */
async function letGo(request: 'wifi.switch' | 'wifi.remove', usbFails = false) {
  const fake = fakeAdb()
  fake.write('serialno', 'OLD1')
  if (usbFails) fake.write('usb-fails', '')
  fake.write('devices', '10.0.0.7:5555 device model:Galaxy_S8')
  const opened = await open(fake, structuredClone(OLD))
  await opened.until((state) => state.phones[0]?.id === 'OLD1' && state.phones[0].wifi && !state.phones[0].open)
  await opened.worker.request(request, { id: 'OLD1', on: false })
  await opened.until((state) => state.phones[0].busy)
  await sleep(300)
  fake.write('devices', '')
  const state = await opened.until((state) => !state.phones[0]?.busy)
  assert.deepEqual(goodbye(fake), CLOSED)
  return { ...opened, state }
}

test('switching an old phone off closes its port, and then it needs USB', async () => {
  const { worker, state } = await letGo('wifi.switch')
  const { wifi, open, needsUsb, problem } = state.phones[0]
  assert.deepEqual({ wifi, open, needsUsb, problem }, { wifi: false, open: false, needsUsb: true, problem: null })
  await worker.deactivate()
})

test('removing an old phone closes its port', async () => {
  const { worker, state } = await letGo('wifi.remove')
  assert.deepEqual(state.phones, [])
  await worker.deactivate()
})

test('says when the port of an old phone could not be closed', async () => {
  for (const request of ['wifi.switch', 'wifi.remove'] as const) {
    const { worker, until, state } = await letGo(request, true)
    assert.deepEqual([state.phones[0].wifi, state.phones[0].problem, state.phones[0].open], [false, 'port', true])
    // Told once, it can be removed.
    await worker.request('wifi.remove', { id: 'OLD1' })
    await until((state) => state.phones.length === 0)
    await worker.deactivate()
  }
})

/** A protobuf field: a number, or bytes or text with their length. */
function field(number: number, value: number | string | Buffer): Buffer {
  const varint = (n: number): number[] => (n > 127 ? [(n & 127) | 128, ...varint(n >> 7)] : [n])
  if (typeof value === 'number') return Buffer.from([...varint(number << 3), ...varint(value)])
  const body = Buffer.from(value as string)
  return Buffer.concat([Buffer.from([...varint((number << 3) | 2), ...varint(body.length)]), body])
}
/** One service as Platform-Tools 37.0.3 sends it, with the fields that are not used here. */
function service(name: string, kind: 'pairing' | 'connect', ip: string, port: number): Buffer {
  const inner = [field(1, name), field(2, `_adb-tls-${kind}._tcp`), field(4, ip), field(5, 'fe80::1'), field(6, port), field(7, 'Pixel'), field(12, 'a.local')]
  return field(kind === 'pairing' ? 3 : 2, Buffer.concat([field(1, Buffer.concat(inner)), field(2, 1)]))
}
const frame = (body: Buffer) => Buffer.concat([Buffer.from(body.length.toString(16).padStart(4, '0')), body])

/** A stand-in for the adb server's socket, for the length of `work`. */
async function withServer(answer: string | Buffer | (() => string | Buffer), work: (server: { asked: string[]; open: Set<Socket>; send(body: Buffer): void }) => Promise<void>) {
  const asked: string[] = []
  const open = new Set<Socket>()
  const server = createServer((socket) => {
    open.add(socket)
    socket.on('close', () => open.delete(socket))
    socket.on('error', () => {})
    socket.once('data', (data) => {
      asked.push(data.toString())
      socket.write(typeof answer === 'function' ? answer() : answer)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  process.env.ANDROID_ADB_SERVER_PORT = String((server.address() as { port: number }).port)
  try {
    await work({
      asked,
      open,
      // In two pieces, as a network may deliver it.
      send: (body) => open.forEach((socket) => (socket.write(frame(body).subarray(0, 9)), setTimeout(() => socket.write(frame(body).subarray(9)), 20)))
    })
  } finally {
    process.env.ANDROID_ADB_SERVER_PORT = '1'
    for (const socket of open) socket.destroy()
    server.close()
  }
}
const eventually = async (ready: () => unknown) => {
  for (let i = 0; i < 100 && !ready(); i++) await sleep(30)
  assert.ok(ready())
}
/** Has the worker wait for other times, for the length of `work`. */
async function withDelays(other: Partial<typeof delays>, work: () => Promise<void>) {
  const usual = { ...delays }
  Object.assign(delays, other)
  try {
    await work()
  } finally {
    Object.assign(delays, usual)
  }
}
const OKAY = Buffer.concat([Buffer.from('OKAY'), frame(Buffer.alloc(0))])

test('reads what the adb server tells of phones', () => {
  const both = Buffer.concat([service('adb-A-b', 'connect', '10.0.0.2', 35069), field(9, 7), service('studio-x', 'pairing', '10.0.0.3', 4000)])
  assert.deepEqual(decodeServices(both), [
    { name: 'adb-A-b', type: 'connect', address: '10.0.0.2:35069' },
    { name: 'studio-x', type: 'pairing', address: '10.0.0.3:4000' }
  ])
  assert.deepEqual(decodeServices(Buffer.alloc(0)), [])
  for (const bad of [both.subarray(0, 20), Buffer.from('hello'), field(2, field(1, field(1, 'x'))), service('a', 'connect', '--help', 1)]) {
    assert.throws(() => decodeServices(bad))
  }
})

test('finds the adb server where adb does', () => {
  const at = (env: object) => serverAddress(env as NodeJS.ProcessEnv)
  assert.deepEqual(at({}), { host: '127.0.0.1', port: 5037 })
  assert.deepEqual(at({ ANDROID_ADB_SERVER_PORT: '5038', ANDROID_ADB_SERVER_ADDRESS: 'box' }), { host: 'box', port: 5038 })
  assert.deepEqual(at({ ADB_SERVER_SOCKET: 'tcp:box:5039', ANDROID_ADB_SERVER_PORT: '1' }), { host: 'box', port: 5039 })
  assert.deepEqual(at({ ADB_SERVER_SOCKET: 'tcp:5039' }), { host: '127.0.0.1', port: 5039 })
  assert.equal(at({ ADB_SERVER_SOCKET: 'localfilesystem:/tmp/adb' }), null)
  assert.equal(at({ ANDROID_ADB_SERVER_PORT: 'x' }), null)
})

test('pairs by QR code and by code when told of the phone, without looking', async () => {
  await withServer(OKAY, async ({ asked, open: sockets, send }) => {
    const fake = fakeAdb()
    fake.write('result', 'Failed: Wrong password or connection was dropped.')
    const { worker, until } = await open(fake)
    const { qr } = await until((state) => state.adb)
    const [, name, password] = /S:(.+);P:(.+);;$/.exec(readQr(qr))!
    await eventually(() => asked.length && fake.read('track'))
    await sleep(100)
    assert.deepEqual(asked, ['0018host:track-mdns-services'])
    send(service(name, 'pairing', '10.0.0.2', 4000))
    await until((state) => state.attempt?.state === 'failed')
    assert.equal(fake.read('paired'), `10.0.0.2:4000 ${password}`)

    fake.write('result', 'Successfully paired to 10.0.0.2:4001 [guid=adb-SERIAL1-abc]')
    send(service('adb-SERIAL1-abc', 'pairing', '10.0.0.2', 4001))
    const { offers } = await until((state) => state.offers.length)
    await worker.request('wifi.pair', { address: offers[0].address, code: '123456' })
    await until((state) => state.attempt?.state === 'connecting')
    assert.equal(fake.read('paired'), '10.0.0.2:4001 123456')
    // Time still passes: adb is helped along when the phone does not connect by itself.
    fake.write('connect-result', 'connected')
    send(service('adb-SERIAL1-abc', 'connect', '10.0.0.2', 5000))
    await until(() => fake.read('connects'))
    assert.equal(fake.read('connects'), '10.0.0.2:5000')
    assert.equal(fake.lookups(), 0)

    assert.equal(sockets.size, 1)
    await worker.deactivate()
    await eventually(() => sockets.size === 0)
  })
})

test('looks for phones itself when the server cannot tell, and stops with the panel', async () => {
  for (const answer of ['FAIL0007unknown', Buffer.concat([Buffer.from('OKAY'), frame(Buffer.from('hello'))]), 'OKAYzzzz']) {
    await withDelays({ rewatch: 300 }, () => withServer(answer, async ({ asked, open: sockets }) => {
      const fake = fakeAdb()
      const { worker, until } = await open(fake)
      await until((state) => state.adb)
      await eventually(() => asked.length && fake.lookups())
      fake.write('services', 'adb-A-b\t_adb-tls-pairing._tcp\t10.0.0.2:4000\n')
      await until((state) => state.offers.length)
      // Nor will it be asked again.
      await sleep(500)
      assert.equal(asked.length, 1)
      assert.equal(sockets.size, 0)
      await worker.deactivate()
      const count = fake.lookups()
      await sleep(1_300)
      assert.equal(fake.lookups(), count)
    }))
  }
})

test('looks itself when the server goes away, and listens again when it is back', async () => {
  await withServer(OKAY, async ({ asked, open: sockets, send }) => {
    const fake = fakeAdb()
    const { worker, until } = await open(fake)
    await until((state) => state.adb)
    await eventually(() => asked.length && fake.read('track'))
    await sleep(100)
    const before = fake.lookups()
    for (const socket of sockets) socket.destroy()
    await eventually(() => fake.lookups() >= before + 2)
    await until(() => true)
    fake.write('devices', `${WIFI} device model:Pixel_6`)
    await until((state) => state.phones.length)
    await eventually(() => asked.length === 2)
    await sleep(100)
    send(service('adb-A-b', 'pairing', '10.0.0.2', 4000))
    await until((state) => state.offers.length)
    await worker.deactivate()
  })
})

test('listens again after a late first answer', async () => {
  const answers = ['', OKAY]
  await withDelays({ rewatch: 300 }, () =>
    withServer(() => answers.shift()!, async ({ asked, send }) => {
      const fake = fakeAdb()
      const { worker, until } = await open(fake)
      await until((state) => state.adb)
      await eventually(() => asked.length)
      // Meanwhile, and until the watch answers, adb is asked.
      const before = fake.lookups()
      await until(() => asked.length === 2)
      assert.ok(fake.lookups() > before)
      await sleep(200)
      const after = fake.lookups()
      send(service('adb-A-b', 'pairing', '10.0.0.2', 4000))
      await until((state) => state.offers.length)
      await sleep(1_200)
      assert.equal(fake.lookups(), after)
      await worker.deactivate()
    })
  )
})

test('listens again after a connection error, and not once the panel is closed', async () => {
  await withDelays({ rewatch: 300 }, async () => {
    const fake = fakeAdb()
    const { worker, until } = await open(fake)
    await until((state) => state.adb)
    await eventually(() => fake.lookups())
    await sleep(200)
    // The server is there only now, and the device list does not change.
    await withServer(OKAY, async ({ asked, send }) => {
      await until(() => asked.length)
      await sleep(100)
      send(service('adb-A-b', 'pairing', '10.0.0.2', 4000))
      await until((state) => state.offers.length)
      assert.equal(asked.length, 1)
    })
    await sleep(100)
    await worker.deactivate()
    await withServer(OKAY, async ({ asked }) => {
      await sleep(600)
      assert.equal(asked.length, 0)
    })
  })
})

test('forgets to listen again when the panel is closed, also if it is opened again', async () => {
  await withDelays({ rewatch: 3_000 }, async () => {
    const fake = fakeAdb()
    const { worker, until } = await open(fake)
    await until((state) => state.adb)
    await eventually(() => fake.lookups() && fake.read('track'))
    const failed = Date.now()
    const pid = Number(fake.read('track'))
    await eventually(() => {
      try {
        process.kill(pid, 0)
        return false
      } catch {
        return true
      }
    })
    // Opened again, with a server that takes long to start: nothing is to be asked of it before.
    fake.write('starting', '')
    await withServer(OKAY, async ({ asked }) => {
      const opened = until(() => asked.length)
      try {
        await sleep(failed + 3_500 - Date.now())
        assert.equal(asked.length, 0)
      } finally {
        rmSync(fake.path('starting'))
      }
      await opened
      assert.equal(asked.length, 1)
      await worker.deactivate()
    })
  })
})

test('listens again after a closed socket, without a change of the device list', async () => {
  await withDelays({ rewatch: 300 }, () =>
    withServer(OKAY, async ({ asked, open: sockets, send }) => {
      const fake = fakeAdb()
      const { worker, until } = await open(fake)
      await until((state) => state.adb)
      await eventually(() => asked.length && fake.read('track'))
      await sleep(200)
      for (const socket of sockets) socket.destroy()
      await until(() => asked.length === 2)
      await sleep(100)
      send(service('adb-A-b', 'pairing', '10.0.0.2', 4000))
      await until((state) => state.offers.length)
      await worker.deactivate()
    })
  )
})

const starts = (fake: ReturnType<typeof fakeAdb>) => fake.read('log')!.split('\n').filter((line) => line.startsWith('track-devices')).length

test('starts the device watch less and less often while adb fails', async () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map(retrackDelay), [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000])
  await withDelays({ retrack: 20, retrackMax: 600 }, async () => {
    const fake = fakeAdb()
    fake.write('track-fails', 'adb: cannot connect to daemon')
    const { worker, until } = await open(fake)
    await until((state) => state.error)
    // What else the opening had to tell.
    await sleep(800)
    // Used, the panel has it tried at once, and then soon again.
    const before = starts(fake)
    await worker.request('wifi.used', {})
    await sleep(300)
    assert.ok(starts(fake) >= before + 3)

    // The same error again is no news for the panel, which then waits for its full time.
    const { rev } = await until(() => true)
    const same = (await worker.request('wifi.watch', { rev })) as unknown as State
    assert.deepEqual([same.rev, same.error], [rev, 'adb: cannot connect to daemon'])
    assert.ok(starts(fake) < 25)

    // It recovers by itself, and a watch that held for a while starts the count anew.
    rmSync(fake.path('track-fails'))
    fake.write('devices', `${WIFI} device model:Pixel_6`)
    assert.equal((await until((state) => state.phones[0]?.wifi)).error, '')
    await sleep(800)
    const held = starts(fake)
    // As after one `adb kill-server`.
    process.kill(Number(fake.read('track')))
    await sleep(300)
    assert.equal(starts(fake), held + 1)
    await until((state) => state.phones[0]?.wifi)

    // Nothing is left to start it once the panel is closed.
    fake.write('track-fails', 'gone')
    process.kill(Number(fake.read('track')))
    await until((state) => state.error === 'gone')
    await worker.deactivate()
    await sleep(100)
    const closed = starts(fake)
    await sleep(800)
    assert.equal(starts(fake), closed)
  })
})

test('starts the device watch less and less often when it lists devices and ends each time', async () => {
  await withDelays({ retrack: 20, retrackMax: 600 }, async () => {
    const fake = fakeAdb()
    fake.write('track-ends', '')
    const { worker, until } = await open(fake)
    await until((state) => state.error)
    for (const end = Date.now() + 1_500; Date.now() < end; await sleep(20)) await until(() => true)
    assert.ok(starts(fake) >= 4 && starts(fake) <= 12)
    await worker.deactivate()
  })
})

test('starts the device watch at once when adb answers again, but not each time it answers', async () => {
  await withDelays({ retrack: 60_000, retrackMax: 60_000 }, async () => {
    const fake = fakeAdb()
    fake.write('track-fails', 'down')
    fake.write('mdns-fails', 'down')
    fake.write('devices', `${WIFI} device model:Pixel_6`)
    const { worker, until } = await open(fake)
    await until((state) => state.error)
    await eventually(() => fake.lookups() >= 2)
    assert.equal(starts(fake), 1)
    rmSync(fake.path('track-fails'))
    rmSync(fake.path('mdns-fails'))
    await until((state) => state.phones[0]?.wifi)
    assert.equal(starts(fake), 2)

    fake.write('track-ends', '')
    process.kill(Number(fake.read('track')))
    await until((state) => state.error)
    const before = fake.lookups()
    await until(() => fake.lookups() >= before + 2)
    assert.equal(starts(fake), 2)
    await worker.deactivate()
  })
})

test('forgets to start the device watch again when the panel is closed, also if it is opened again', async () => {
  await withDelays({ retrack: 3_000 }, async () => {
    const fake = fakeAdb()
    fake.write('track-fails', 'down')
    fake.write('devices', `${WIFI} device model:Pixel_6`)
    const { worker, until } = await open(fake)
    await until((state) => state.error)
    const failed = Date.now()
    // Without a watch from the panel, it counts as closed.
    await sleep(1_800)
    rmSync(fake.path('track-fails'))
    // Opened again, with a server that takes long to start: the watch would start one of its own.
    fake.write('starting', '')
    const opened = until((state) => state.phones[0]?.wifi)
    try {
      // Nor does using the panel bring the forgotten watch forward.
      await sleep(200)
      await worker.request('wifi.used', {})
      await sleep(failed + 3_500 - Date.now())
      assert.equal(starts(fake), 1)
    } finally {
      rmSync(fake.path('starting'))
    }
    await opened
    assert.equal(starts(fake), 2)
    await worker.deactivate()
  })
})

/** Whether the device watch runs. */
const tracks = (fake: ReturnType<typeof fakeAdb>) => {
  try {
    return process.kill(Number(fake.read('track')), 0)
  } catch {
    return false
  }
}

test('only listens for a while after the panel is closed, and starts nothing when it is opened again', async () => {
  await withDelays({ rest: 2_500 }, () =>
    withServer(OKAY, async ({ asked, open: sockets, send }) => {
      const fake = fakeAdb()
      fake.write('devices', `${WIFI} device model:Pixel_6`)
      const { worker, until } = await open(fake)
      const { qr } = await until((state) => state.phones[0]?.wifi)
      await sleep(200)
      const log = fake.read('log')
      // Closed since 1.5 s: the QR code that was shown is of no use now.
      await sleep(2_000)
      send(service(/S:(.+);P:/.exec(readQr(qr))![1], 'pairing', '10.0.0.2', 4000))
      await sleep(100)
      const again = await until(() => true)
      assert.ok(again.phones[0].wifi && !again.phones[0].checking)
      assert.notEqual(again.qr.path, qr.path)
      await sleep(200)
      assert.deepEqual([fake.read('log'), fake.lookups(), asked.length, sockets.size], [log, 0, 1, 1])

      // Opened again, it is not stopped by the time it was closed before.
      await until(() => true)
      assert.deepEqual([tracks(fake), sockets.size], [true, 1])
      await sleep(1_500 + 2_500 + 500)
      assert.deepEqual([tracks(fake), sockets.size], [false, 0])
      await worker.deactivate()
    })
  )
})

test('stops at once when there is more to do than listen while the panel is closed', async () => {
  const happens: Record<string, (fake: ReturnType<typeof fakeAdb>, sockets: Set<Socket>) => void> = {
    'the watch for phones ends': (_, sockets) => sockets.forEach((socket) => socket.destroy()),
    'the device watch ends': (fake) => process.kill(Number(fake.read('track'))),
    'a phone connects': (fake) => fake.write('devices', '10.0.0.7:5555 device model:Other')
  }
  for (const [name, happen] of Object.entries(happens)) {
    await withServer(OKAY, async ({ open: sockets }) => {
      const fake = fakeAdb()
      const { worker, until } = await open(fake)
      await until((state) => state.adb)
      await eventually(() => sockets.size && fake.read('track'))
      await sleep(2_000)
      assert.deepEqual([tracks(fake), sockets.size], [true, 1], name)
      const log = fake.read('log')
      happen(fake, sockets)
      await sleep(400)
      assert.deepEqual([tracks(fake), sockets.size], [false, 0], name)
      assert.deepEqual([fake.read('log'), fake.lookups()], [log, 0], name)
      await worker.deactivate()
    })
  }
})

test('does not rest while a phone is being switched on', async () => {
  await withServer(OKAY, async ({ open: sockets, send }) => {
    const fake = fakeAdb()
    fake.write('connect-result', 'connected')
    writeFileSync(fake.path('known'), formatKnown(['adb-SERIAL1-abc']))
    const { worker, until } = await open(fake)
    await until((state) => state.phones.length)
    await eventually(() => sockets.size && fake.read('track'))
    await worker.request('wifi.switch', { id: 'SERIAL1', on: true })
    await until((state) => state.phones[0].busy)
    await sleep(2_000)
    // Listening on, this would have the phone connected with nobody looking.
    send(service('adb-SERIAL1-abc', 'connect', '10.0.0.2', 5000))
    await sleep(700)
    assert.equal(fake.read('connects'), null)
    assert.deepEqual([tracks(fake), sockets.size], [false, 0])
    await worker.deactivate()
  })
})

test('says why phones cannot be found when the watch does not answer', async () => {
  await withServer('OKAY', async () => {
    const fake = fakeAdb()
    fake.write('mdns-fails', 'mdns is off')
    const { worker, until } = await open(fake)
    await until((state) => state.error === 'mdns is off')
    await worker.deactivate()
  })
})

test('looks less often after two minutes, and often again when the panel is used', async () => {
  const fake = fakeAdb()
  const { worker } = await open(fake)
  const now = Date.now
  let stopped = false
  const panel = (async () => {
    for (let rev = 0; !stopped; ) rev = ((await worker.request('wifi.watch', { rev })) as unknown as State).rev
  })()
  const during = async (ms: number) => {
    const before = fake.lookups()
    await sleep(ms)
    return fake.lookups() - before
  }
  try {
    await sleep(300)
    assert.ok((await during(2_500)) >= 2)
    Date.now = () => now() + 130_000
    // The lookup that was already due, at most.
    await sleep(1_100)
    assert.equal(await during(2_500), 0)
    const before = fake.lookups()
    await worker.request('wifi.used', {})
    await sleep(200)
    assert.equal(fake.lookups(), before + 1)
    assert.ok((await during(2_500)) >= 2)
  } finally {
    Date.now = now
    stopped = true
    await worker.deactivate()
    await panel
  }
})

test('does not call a phone disconnected before adb has listed any', async () => {
  const fake = fakeAdb()
  fake.write('devices', '')
  const { worker, until } = await open(fake, { phones: { SERIAL1: { model: 'Pixel 6', guids: ['adb-SERIAL1-abc'], address: null } } })
  const first = (await worker.request('wifi.watch', { rev: 0 })) as unknown as State
  assert.deepEqual([first.phones[0].checking, first.phones[0].wifi], [true, false])
  await until((state) => !state.phones[0].checking)
  await worker.deactivate()
})

test('removes a phone, and does not remember it while adb lets go', async () => {
  const fake = fakeAdb()
  writeFileSync(fake.path('known'), formatKnown(['adb-SERIAL1-abc', 'adb-SERIAL2-def']))
  fake.write('devices', `SERIAL1 device usb:1 model:Pixel_6\n${WIFI} device model:Pixel_6`)
  const { worker, until, host } = await open(fake)
  await until((state) => state.phones.length === 2 && state.phones[0].wifi)
  await worker.request('wifi.remove', { id: 'SERIAL1' })
  await until((state) => state.phones[0].busy)
  await sleep(300)
  fake.write('devices', 'SERIAL1 device usb:1 model:Pixel_6')
  const { phones } = await until((state) => !state.phones[0].busy)
  assert.equal(fake.read('disconnects'), WIFI)
  assert.deepEqual(goodbye(fake), [`disconnect ${WIFI}`])
  // On USB it is still shown, as any phone is.
  assert.deepEqual(phones.map(({ id, usb, saved }) => [id, usb, saved]), [['SERIAL1', true, false], ['SERIAL2', false, true]])
  await worker.request('wifi.remove', { id: 'SERIAL2' })
  await until((state) => state.phones.length === 1)
  assert.deepEqual(parseKnown(readFileSync(fake.path('known'))), [])
  assert.deepEqual((host.data().storage as any).phones, {})
  await worker.deactivate()
})

test('moves an old phone from USB to Wi-Fi, and remembers it', async () => {
  const fake = fakeAdb()
  fake.write('sdk', '28')
  fake.write('serialno', 'OLD1')
  fake.write('devices', 'OLD1 device usb:1 model:Galaxy_S8')
  fake.write('connect-result', 'connected to 10.0.0.7:5555')
  const { worker, until, host } = await open(fake)
  await until((state) => state.phones[0]?.legacy)
  await worker.request('wifi.fromUsb', { id: 'OLD1' })
  await until((state) => state.phones[0].busy)
  await until((state) => !state.phones[0].busy)
  assert.match(fake.read('shells')!, /OLD1 tcpip 5555/)
  assert.equal(fake.read('connects'), '10.0.0.7:5555')
  fake.write('devices', 'OLD1 device usb:1 model:Galaxy_S8\n10.0.0.7:5555 device model:Galaxy_S8')
  const { phones } = await until((state) => state.phones[0].wifi)
  assert.equal(phones.length, 1)
  assert.ok(phones[0].usb && phones[0].saved && !phones[0].legacy)
  await worker.deactivate()

  // Later, unplugged and restarted: it is listed, and says that it needs USB.
  const later = fakeAdb()
  later.write('connect-result', "failed to connect to '10.0.0.7:5555': Connection refused")
  const again = await open(later, host.data().storage)
  await again.until((state) => state.phones[0]?.model === 'Galaxy S8')
  await again.worker.request('wifi.switch', { id: 'OLD1', on: true })
  await again.until((state) => state.phones[0].problem === 'replug')
  await again.worker.deactivate()
})

test('refuses a bad address or code, and says when adb is missing', async () => {
  const worker = await mountWorker(main, { host: mockHost({ settings: { adbPath: '/nowhere/adb' } }) })
  const state = (await worker.request('wifi.watch', { rev: 0 })) as unknown as State
  assert.equal(state.adb, false)
  await assert.rejects(worker.request('wifi.pair', { address: '--help', code: '123456' }))
  await assert.rejects(worker.request('wifi.pair', { address: '10.0.0.2:1', code: '12' }))
  await worker.deactivate()
})

/** Reads the text back out of a QR path, by walking the modules the way a scanner does. */
function readQr({ path }: { path: string }): string {
  const dark = new Set([...path.matchAll(/M(\d+) (\d+)h/g)].map(([, x, y]) => `${Number(x) - 4},${Number(y) - 4}`))
  const reserved = (x: number, y: number) =>
    x === 6 || y === 6 || (x < 9 && y < 9) || (x > 20 && y < 9) || (x < 9 && y > 20) || (x > 19 && x < 25 && y > 19 && y < 25)
  let bits = ''
  let up = true
  for (let right = 28; right > 0; right -= 2) {
    if (right === 6) right--
    for (let i = 0; i < 29; i++) {
      const y = up ? 28 - i : i
      for (const x of [right, right - 1]) {
        if (!reserved(x, y)) bits += dark.has(`${x},${y}`) !== ((x + y) % 2 === 0) ? '1' : '0'
      }
    }
    up = !up
  }
  const length = parseInt(bits.slice(4, 12), 2)
  return Array.from({ length }, (_, i) => String.fromCharCode(parseInt(bits.slice(12 + i * 8, 20 + i * 8), 2))).join('')
}
