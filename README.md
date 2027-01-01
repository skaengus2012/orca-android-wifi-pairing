# android Wi-Fi Pairing

Pair an Android phone for wireless debugging from Orca's right sidebar, as Android Studio's
"Pair devices using Wi-Fi" does.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/marketplace-cover.png" />
  <img src="assets/marketplace-light.png" width="880" alt="The Wi-Fi Pairing panel: phones with connection switches, a pairing QR code, and a paired phone" />
</picture>

- **QR code:** shown as soon as the panel opens. Scan it on the phone and adb pairs and connects.
- **Pairing code:** phones showing a code are found by themselves; type the 6 digits. Where the
  network blocks discovery, enter the IP address and port instead.
- **Your phones:** every phone paired with this computer, here or in Android Studio, whether it is
  connected, a switch to connect or disconnect it, and a button to remove it. The phone keeps this
  computer in its own list of paired devices until it is removed there.
- **Android 10 and older** cannot pair: plug the phone in by USB and press **Use Wi-Fi**. That is
  needed again after the phone restarts or is switched off in the list.
- Steps for a phone that has never been used for development.

A paired phone is an ordinary adb device, so it also appears in Orca's emulator device picker,
Android Studio and Gradle. It reconnects by itself while wireless debugging is on.

Needs Android SDK Platform-Tools, and both devices on the same Wi-Fi. adb is
found from the plugin's `adb path` setting, `ANDROID_HOME`, the default SDK folder or `PATH`.

## Install

```sh
orca plugin install skaengus2012/orca-android-wifi-pairing
```

The first run installs nothing: the plugin runs its own code, so Orca lists the access it asks for and
prints the same command with an approval code. Check the list, then run that command:

```sh
orca plugin install skaengus2012/orca-android-wifi-pairing --approve <code Orca printed>
```

It asks to run its own Node.js process, which starts adb, and to keep its own storage and settings. The
code belongs to that exact version, so use the one Orca prints for you.

Then open **Wi-Fi Pairing** in the right sidebar.

## What the switch does

adb reconnects by itself to every phone listed in its `~/.android/adb_known_hosts.pb`, seconds after
`adb disconnect`. So switching a phone off also takes it out of that file, and switching it on puts it
back. The phone keeps its pairing. Android Studio uses the same file, so a phone that is off here stays
off there too. Switch phones on before uninstalling the plugin, or pair them again afterwards.

**Android 10 and older** is different. **Use Wi-Fi** runs `adb tcpip 5555`, which has the phone listen
on that port. Only computers it has allowed get in, but this connection is **not encrypted**, unlike a
paired one: use it on a network you trust. Switching the phone off, or removing it, closes the port again
with `adb usb`, so switching it back on takes USB and **Use Wi-Fi**. If the phone was not connected, or
the port could not be closed, restart the phone to close it.

As addresses change hands, the plugin asks a phone at a remembered address for its serial number, and
disconnects one that is not the phone it expects.

## Privacy and power use

The QR code holds a random name and password, made on this computer and replaced after each use and
whenever the panel closes. While the panel is on screen, the adb server tells the plugin when a phone
appears on the network, so nothing runs in between. This needs a recent Platform-Tools (seen working in
37.0.3). With one that cannot, adb is asked instead: once a second for two minutes after the panel is
opened or used and while a phone is being connected, and every 5 seconds otherwise.
If listening only failed this time, the plugin tries it again within a minute. If adb's watch of connected
devices keeps ending, it is started again less and less often, down to every 30 seconds, and at once when
you use the panel or when adb can look for phones again.

About 6 seconds after the panel closes, its QR code no longer works and adb is not started any more. Where
the adb server tells of phones, the plugin keeps listening for 10 more seconds, so that opening the panel
again soon starts nothing anew. Then all of it has stopped. The shared adb server is left running, since
Android Studio uses it too.

## Develop

`src/worker.ts` runs adb, `src/known.ts` edits adb's list of known phones,
`src/qr.ts` encodes the QR code, `panel/` draws. No build step.

```sh
orca plugin test .
orca plugin dev watch .
orca plugin install .   # after changes, to update the installed copy
```

## License

[MIT](LICENSE)
