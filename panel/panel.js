import { t } from './text.js'

const $ = (id) => document.getElementById(id)
const MANUAL = ''
let rev = 0
let attempt = null
let loop = null
/** The phone picked by hand; until then the first one found is used. */
let picked = null

const steps = (id, lines) => $(id).replaceChildren(...lines.map((line) => Object.assign(document.createElement('li'), { textContent: line })))
const icon = (path) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`
const PHONE = icon('M8 2.500h8a2 2 0 0 1 2 2v15a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2v-15a2 2 0 0 1 2-2zM11 18.500h2')
const CHECK = icon('M5 12.500l4.500 4.500L19 7.500')
const TRASH = icon('M4 7h16M9 7V4.500h6V7M6.500 7l1 12.500h9l1-12.500M10 11v5M14 11v5')
const SPINNER = '<i class="spinner"></i>'
for (const [id, text] of Object.entries({
  title: t.title, subtitle: t.subtitle, again: t.another, dismiss: t.dismiss,
  'tab-qr': t.qr, 'tab-code': t.code, 'looking-text': t.looking, 'phone-label': t.phone, 'address-label': t.address,
  'six-label': t.six, pair: t.pair, first: t.first, 'first-note': t.firstNote, 'phones-title': t.phones, old: t.old, 'old-note': t.oldNote
})) $(id).textContent = text
steps('qr-how', t.qrHow)
steps('code-how', t.codeHow)
steps('first-how', t.firstHow)
steps('old-how', t.oldHow)
$('qr').setAttribute('aria-label', t.qrAlt)

function showTab(name) {
  for (const tab of ['qr', 'code']) {
    $(`tab-${tab}`).setAttribute('aria-selected', String(tab === name))
    $(`view-${tab}`).hidden = tab !== name
  }
}
$('tab-qr').onclick = () => showTab('qr')
$('tab-code').onclick = () => showTab('code')
showTab('qr')

/** A pairing that goes well takes the card over; one that failed leaves the code there to try again. */
function showResult() {
  const stages = {
    pairing: [SPINNER, t.pairing, t.pairingNote],
    connecting: [SPINNER, t.connecting, t.connectingNote],
    connected: [CHECK, attempt?.model || t.connected, t.connectedNote],
    paired: [PHONE, t.paired, t.pairedNote]
  }
  const stage = stages[attempt?.state]
  $('stage-body').hidden = !stage
  $('setup').hidden = !!stage
  if (stage) {
    if ($('stage').dataset.state !== attempt.state) $('badge').innerHTML = stage[0]
    $('stage-title').textContent = stage[1]
    $('stage-note').textContent = stage[2]
  }
  $('stage').dataset.state = stage ? attempt.state : ''
  $('stage').className = attempt?.state === 'connected' ? 'good' : ''
  $('again').hidden = !['connected', 'paired'].includes(attempt?.state)

  const failed = { code: t.failedCode, unreachable: t.failedUnreachable, other: t.failedOther + attempt?.message }
  $('failure').hidden = attempt?.state !== 'failed'
  $('failure-text').textContent = attempt?.state === 'failed' ? failed[attempt.reason] : ''
}

function showOffers(offers) {
  const options = offers.map((offer) => new Option(offer.model, offer.address))
  $('phone').replaceChildren(...options, new Option(t.manual, MANUAL))
  const keep = picked !== null && (picked === MANUAL || offers.some((offer) => offer.address === picked))
  if (!keep) picked = null
  $('phone').value = picked ?? offers[0]?.address ?? MANUAL
  $('looking').hidden = offers.length > 0
  showForm()
}
function showForm() {
  $('address-row').hidden = $('phone').value !== MANUAL
  const address = $('phone').value || $('address').value.trim()
  const busy = ['pairing', 'connecting'].includes(attempt?.state)
  $('pair').disabled = busy || !/:\d+$/.test(address) || !/^\d{6}$/.test($('six').value)
  return address
}
$('phone').onchange = () => {
  picked = $('phone').value
  showForm()
}
$('address').oninput = showForm
$('six').oninput = () => {
  $('six').value = $('six').value.replace(/\D/g, '')
  showForm()
}
$('form').onsubmit = (event) => {
  event.preventDefault()
  const address = showForm()
  if ($('pair').disabled) return
  const code = $('six').value
  $('six').value = ''
  showForm()
  orca.plugin.request('wifi.pair', { address, code }).catch((error) => {
    attempt = { state: 'failed', reason: 'other', message: error.message }
    showResult()
  })
}
$('again').onclick = $('dismiss').onclick = () => void orca.plugin.request('wifi.reset').catch(() => {})

function describe(phone) {
  if (phone.busy) return t.working
  if (phone.checking) return t.checking
  if (phone.problem) return t.problems[phone.problem] + phone.message
  if (phone.wifi) return phone.usb ? t.onBoth : t.onWifi
  if (phone.usb) return t.onUsb
  return t[phone.state] ?? (phone.state || (phone.needsUsb ? t.needsUsb : t.off))
}
const ask = (name, input) => void orca.plugin.request(name, input).catch(() => {})

let listed = []
/** The phone whose removal waits for a yes. */
let removing = null
function askRemoval(id, focus) {
  removing = id
  showPhones(listed)
  $('phones').querySelector(`[data-control="${CSS.escape(focus)}"]`)?.focus()
}

function showPhones(phones) {
  listed = phones
  if (!phones.some((phone) => phone.id === removing && phone.saved && !phone.busy)) removing = null
  // The list is drawn anew on every change: give the focus back to the control that had it.
  const focused = document.activeElement?.dataset.control
  const rows = phones.map((phone) => {
    const asking = phone.id === removing
    const row = document.createElement('li')
    row.className = asking ? 'asking' : phone.problem ? 'bad' : phone.wifi ? 'wifi' : ''
    row.innerHTML = `${PHONE}<div class="about"><div class="name"></div><div class="how"></div></div>`
    row.querySelector('.name').textContent = phone.model
    row.querySelector('.how').textContent = asking ? (phone.open ? t.removeOpen : t.removeNote) : describe(phone)
    const button = (name, className, text, onclick) => {
      const control = Object.assign(document.createElement('button'), { className, textContent: text, onclick, disabled: phone.busy || phone.checking })
      control.dataset.control = `${name} ${phone.id}`
      row.append(control)
      return control
    }
    if (asking) {
      button('cancel', '', t.cancel, () => askRemoval(null, `delete ${phone.id}`))
      button('remove', 'danger', t.remove, () => {
        removing = null
        ask('wifi.remove', { id: phone.id })
      })
      return row
    }
    if (phone.saved) {
      const remove = button('delete', 'delete', '', () => askRemoval(phone.id, `cancel ${phone.id}`))
      remove.innerHTML = TRASH
      remove.title = t.remove
      remove.setAttribute('aria-label', t.removeLabel + phone.model)
    }
    if (phone.legacy) {
      button('usb', '', t.useWifi, () => ask('wifi.fromUsb', { id: phone.id }))
    } else if (phone.saved && !phone.needsUsb) {
      const toggle = button('switch', 'switch', '', () => ask('wifi.switch', { id: phone.id, on: !phone.wifi }))
      toggle.setAttribute('role', 'switch')
      toggle.setAttribute('aria-checked', String(phone.wifi))
      toggle.setAttribute('aria-label', t.toggle + phone.model)
    }
    return row
  })
  $('phones').replaceChildren(...rows)
  $('phones-section').hidden = rows.length === 0
  if (focused) $('phones').querySelector(`[data-control="${CSS.escape(focused)}"]`)?.focus()
}

function show(state) {
  attempt = state.attempt
  $('problem').hidden = state.adb && !state.error
  const problem = state.adb ? state.error : t.noAdb
  // Whatever was reported before a problem came up did not ask to try again.
  if (problem && problem !== $('problem').textContent) usedAt = 0
  $('problem').textContent = problem
  $('pairing').hidden = !state.adb
  $('qr').setAttribute('viewBox', `0 0 ${state.qr.size} ${state.qr.size}`)
  $('qr').firstElementChild.setAttribute('d', state.qr.path)
  showResult()
  showOffers(state.offers)
  showPhones(state.phones)
}

async function watch(signal) {
  while (!signal.aborted) {
    try {
      const state = await orca.plugin.request('wifi.watch', { rev }, { signal, timeoutMs: 30_000 })
      if (signal.aborted) return
      if (state && state.rev !== rev) {
        rev = state.rev
        show(state)
      }
      // No frames, no requests: if Orca stops painting this panel, the worker stops adb.
      await new Promise(requestAnimationFrame)
    } catch (error) {
      if (signal.aborted) return
      $('problem').hidden = false
      $('problem').textContent = error.message
      rev = 0
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    }
  }
}
function sync() {
  loop?.abort()
  loop = null
  if (document.hidden) return
  loop = new AbortController()
  void watch(loop.signal)
}
document.addEventListener('visibilitychange', sync)

// Where adb has to be asked for phones, it is asked more often while the panel is in use. With a problem
// shown, using the panel also has the worker try again right away.
let usedAt = Date.now()
for (const event of ['pointerdown', 'keydown']) {
  document.addEventListener(event, () => {
    if (Date.now() - usedAt < ($('problem').hidden ? 30_000 : 2_000)) return
    usedAt = Date.now()
    ask('wifi.used', {})
  })
}
sync()
