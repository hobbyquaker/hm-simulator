# Changelog

All notable changes of hm-simulator. The release workflow takes each version's section from here for the
GitHub release notes.

## 1.7.0 — 2026-12-13

- VirtualDevices answers `getParamsetDescription` and `getParamset` of an address it does not know,
  and `getParamsetDescription` of a paramset a known channel does not list, with an empty struct
  `{}`, as measured on openccu-lite 2.3.0; it answered the unknown-instance and unknown-paramset
  faults. rfd, hs485d and hmipserver keep the faults.
- VirtualDevices sends a channel's `CHILDREN` as the empty string, not an empty array, in
  `listDevices`, `getDeviceDescription` and `newDevices`, as measured on openccu-lite 2.3.0; a
  group's own `CHILDREN` stays an array, and so do the other interfaces'. A client that decodes
  `CHILDREN` strictly as an array must take a string as well - the real VirtualDevices sends one.
- With `deviceLogic`, a virtual actuator channel's output is recomputed only when a level really
  changes: writing the level a channel already has - to apply a changed rule, say - leaves the
  output as it is, as measured on an HmIPW-DRS8. It was recomputed at every write.
- A parameter's `SPECIAL` value outside `MIN`..`MAX` - a BidCos time's `NOT_USED` 111600 with
  `MAX` 108000 - is accepted by `putParamset` and `setValue` and not clamped by rfd's MASTER mode,
  as rfd does (measured on an HM-LC-Sw1-Pl-2's link); it was refused as out of range.
- `data/fixtures/universal-light.json`: an HmIP-RGBW (1.0.52) and an HmIP-DRG-DALI (1.4.8) with
  their `UNIVERSAL_LIGHT_RECEIVER` and `UNIVERSAL_LIGHT_WEEK_PROFILE` channels, hmipserver's
  descriptions as pydevccu recorded them; the descriptions are in the bundled set as well.
- The XML-RPC answers carry the bytes the interface processes send, measured on firmware 3.89.14
  and 3.89.11 (`interfaces.<iface>.xmlrpcStyle`): ISO-8859-1 declared in the prolog, integers as
  `<i4>`; hmipserver's and VirtualDevices' one-line answer with only a length header, rfd's and
  hs485d's XmlRpc++ layout with its `Server` and `Content-Type` headers. A client that reads the
  answers as UTF-8 whatever the prolog says now sees non-ASCII text the way it would on a CCU
  (homematic-xmlrpc's client wants `responseEncoding: 'latin1'`).
- hmipserver and VirtualDevices answer a method they do not have with an empty 200
  (`interfaces.<iface>.unknownMethodAnswer`), not a fault; rfd and hs485d name the method in
  their fault (`-1 getVersion: unknown method name`), over BIN-RPC as well.
- hs485d has no `getVersion`; VirtualDevices answers it with `UNDEFINED`.
- `xmlrpcStyle: 'plain'` and `unknownMethodAnswer: 'fault'` give the answers of 1.6.0 and before,
  for a test that relies on them.

## 1.6.0 — 2026-12-13

- The option `deviceLogic` (also per interface, and `--device-logic`): the devices act on their
  own. Direct links run: a key press (`PRESS_SHORT`, `PRESS_LONG`, ... on a key or a virtual key,
  by a client or by the device) or a sensor's state change drives every receiver linked to the
  sender, by the receiver's LINK paramset - the action type, the jump table reduced to its end
  state, the condition table against `COND_VALUE_LO`/`HI`, `ON_LEVEL`/`OFF_LEVEL`, `ON_TIME` as an
  off timer, one dim step per long press. `activateLinkParamset` runs the profile the same way. The
  new scenario call `sendCondition` sends a condition value of the test's choosing. Off by default:
  nothing changes for a test that does not ask for it.
- With `deviceLogic`, virtual actuator channels combine: an HmIP output's transmitter reports
  `(((0 o A) o B) o C)` over the 17 `LOGIC_COMBINATION` rules (`LOGIC_COMBINATION_2` for a blind's
  slats) at every level change of A, B or C, so a changed rule applies at the next level change, as
  measured; the interface option `transmitterEventDelay` delays the report by the transmitter's
  `EVENT_DELAY_*`. A BidCos dimmer combines its real and virtual channels the same way. The new
  scenario call `getOutputs` shows each output with its channels' rules and levels.
- `replaceDevice` tells the clients `replaceDevice(interface_id, oldAddress, newAddress)`, as the
  specification names the callback, before the old device's `deleteDevices`; it sent only the
  latter.
- `setConfigPending` and `clearConfigPending` are scenario calls on the control port as well: a
  test raises a `CONFIG_PENDING` that stays (`{sticky: true}`) whatever `configPendingDelay` says.
- `data/fixtures/lab-2026-09.json`: the HM-CC-TC's week profile in `paramsets` ends every day at
  24:00 (the descriptions' defaults left end times at 0, which a week editor refuses), and the
  descriptions of a VirtualDevices heating group (`HmIP-HEATING` 1.0.0) for a test that adds one.
- With `deviceLogic`, week programs run: a `*_WEEK_PROFILE` channel's fixed-time entries fire on
  the simulator's clock and set their level on the virtual channels their `WP_TARGET_CHANNELS` bits
  name (bit n = the n-th virtual channel, measured); `fireWeekProgramEntry` and `runWeekPrograms`
  fire them on demand.
- The temporary key of `setTempKey` ends with the install mode (switched off, run out, or the
  interface restarted), as the specification describes it; it stayed until the next `setTempKey`.
- `setInstallMode`'s mode 2 resets the MASTER paramsets of the devices that join in it; every call
  is recorded, the new scenario call `getInstallModeLog` answers them.
- The new scenario call `removeInclusion` takes a device of `scriptInclusion` out of reach again.
- `data/fixtures/devices.json`: `RX_MODE` as real devices answer it - 14 (CONFIG, WAKEUP, BURST) on
  the HM-CC-RT-DN, 0 on the HmIP-PDT; they were 1 and 12. `tools/fixtures-from-paramsets.js` takes
  the value from the measured table `tools/rx-modes.json`, and a test checks every shipped device
  list against the lab dump and that table. hmipserver's `RX_MODE` is loose (0 on mains actuators,
  3 or 4 on battery devices, 12 on HmIP-Wired); the values of `data/devices-hmip.json` are real.
- VirtualDevices answers `getDeviceDescription` of an address it does not know with an empty
  description (every field present, `ADDRESS` and `TYPE` empty, `VERSION` 0), as it does on a CCU
  (measured for HmIP and BidCos heating groups); it answered the unknown-instance fault. rfd, hs485d
  and hmipserver keep the fault.
- `data/fixtures/lab-2026-09.json` and the bundled descriptions carry a heating group as a new one is
  described today: `HmIP-HEATING` 2.0.0 (`VERSION` 131072) with channels 0 to 6, channel 6
  `CLIMATECONTROL_FLOOR_TRANSCEIVER` with VALUES only (measured). The 1.0.0 descriptions stay for
  groups made earlier.
- `offerFirmware` on rfd and hs485d sets no `FIRMWARE_UPDATE_STATE` (their descriptions have no such
  field) and sets `UPDATABLE` to 1; the update then sets `FIRMWARE`. HmIP is unchanged.

- `abortDeleteDevice(address)`, and `deleteDevice` with `DELETE_FLAG_DEFER` (4): an unreachable
  device's delete waits until the device is reachable again, and can be cancelled meanwhile; the
  scenario call `getPendingDeletes` lists the waiting ones (the simulator's model).
- `searchDevices()` on BidCos-Wired: the devices of `scriptNewDevices` join at once, the answer
  counts them (the simulator's model).
- `scriptInclusion`'s option `refuse` scripts an HmIP pairing the key server refuses (`rejected`),
  that does not reach the key server (`aborted`), or of a type the system does not know
  (`unsupported`); `getInclusions` records the result.

## 1.5.1 — 2026-11-09

- XML-RPC answers write their strings untyped, `<value>2.6.0</value>` instead of
  `<value><string>2.6.0</string></value>`, in results, structs, arrays and fault strings alike, as
  rfd, hs485d and hmipserver answer on firmware 3.89.11 (measured). A client decodes both the same;
  one that matched the bytes - ioBroker.discovery looks for `<value>[.\d]+</value>` in the answer
  to `getVersion` - did not recognise the simulator's ports as a CCU's.

## 1.5.0 — 2026-10-30

- `getParamsetId(address, paramset)`, which answered the unknown-method fault: hmipserver's id
  built from the device type, channel index and key (`hmipw-drbl4_2_link`), and on rfd and
  BidCos-Wired the id the device file gives the paramset (`cc_tc_ch_wsr_link`), from the new
  `data/paramset-ids.json` (261 BidCos device types, generated by `tools/paramset-ids.js` from
  OpenCCU-Base's device files), with rfd's `-3 Unknown paramset` and its reading of any other key
  as a peer address - all measured on 3.89.11. The option `paramsetIds` answers first.
- The fixture `data/fixtures/hmip-wired.json`: an HmIPW-DRBL4 blind actuator, HmIPW-DRI32 and
  HmIPW-DRI16 input modules and an HmIPW-WRC6 wall button with their real descriptions (MASTER,
  VALUES, LINK, SERVICE), and five links to the actuator whose LINK paramsets hold what the CCU's
  WebUI writes for the shutter profile chosen (one of them as the WebUI of firmware 3.87 wrote it,
  with the long press's `LONG_PROFILE_ACTION_TYPE` 5 the current WebUI no longer writes).
- The option `paramsets` (and the fixture property of that name for `--devices`): the stored
  values MASTER, VALUES, SERVICE and link paramsets start with, on top of the defaults.
- The interface option `stickyWriteEvents` (default `true`, as before): with `false`, a client's
  `setValue` or `putParamset(VALUES)` on a sticky datapoint (`FLAGS & 16`, the acknowledgement of
  `STICKY_UNREACH`) changes the value and sends no event. A registered client on rfd 3.89.11 got
  none when another client acknowledged the message, so a client that waits for the event shows
  the device as "was unreachable" until its next read; a consumer's test can now ask for that
  (found through occulited's service messages).

## 1.4.0 — 2026-10-03

- `setInstallModeWithWhitelist(on, time, [{ADDRESS, KEY_MODE, KEY}])` on hmipserver, which answered
  the unknown-method fault: it opens the install mode for the listed SGTINs (Homematic Manager's
  pairing with the key from the sticker), `on: false` closes it. The scenario call `scriptInclusion`
  puts an HmIP device in reach of the next install mode: it joins, or - with a whitelist `LOCAL` key
  that is not its own - is declined, nothing joins and the device stays in reach; `getInclusions`
  answers every request with its result (`paired`, `declined`, `ignored`), `getInstallWhitelist` the
  open install mode's list. The simulator's model, not a measurement.

## 1.3.2

- `getParamsetDescription` of an address the interface does not know answers the `unknownInstance`
  fault - `-2 Invalid device` under hmipserver's default table, `-2 Unknown instance` under rfd's -
  as both interface processes do on 3.89.11; it answered `''`. A paramset the channel does not list
  answers the new table entry `unknownParamsetDescription` (`-3 Unknown Paramset` / `-3 Unknown
paramset`, measured); a paramset the channel has but the description set lacks still answers `''`
  (found through node-red-contrib-ccu's handling of the fault on a real CCU).
- `getLinkPeers` of a device address faults on `rfd` with the `notSupported` entry (`-1 Failure`
  under rfd's table, as rfd 3.89.11 answers; `-1 Generic error` under the default one), where it
  answered the peers of all channels; on hmipserver and the other interfaces it answers the channels'
  lists one after the other, a peer linked with two of the channels twice, as hmipserver 3.89.11 does.

## 1.3.1

- `getLinks` without an address reports `FLAGS: 1` (`SENDER_BROKEN`) on every device-internal link of
  `rfd` - a relay's own button on the relay, a dimmer's channel on its virtual channels - as rfd
  3.89.11 does although such a link works; filtered by an address the link carries its stored flags,
  0, as rfd answers there too. A test that shows a client how it handles rfd's flag can now make the
  link with `addLink` instead of seeding it (found through Homematic Manager's links list).
- `replaceDevice` answers `true`, as the specification's `bool` says, where it answered `''` (a
  client that takes the answer as the success saw a replacement that did happen as failed).
- rfd's `listReplaceableDevices` names only the devices of the same type that are unreachable
  (`setReachable(iface, address, false)`); a device that still answers is not replaced.
- The declarations gain `clients` (the registered logic layers per interface, read-only, `Client`),
  `dispatch` with its `DispatchContext` (the servers' entry, which a test may wrap to record calls),
  and `replaceDevice`'s `true` (found through Homematic Manager's tests on 1.3.0).

## 1.3.0

- The calls Homematic Manager makes, measured on rfd and hmipserver of firmware 3.89.11:
  `getKeyMismatchDevice` with the scenario call `scriptKeyMismatch` (a device that holds another
  system's key: heard at the next install mode, paired once `setTempKey` offers its key) and rfd's
  `addDevice(serial)`; `suppressServiceMessages` and `getSuppressedServiceMessages` on hmipserver
  (a suppressed message is left out of `getServiceMessages` and reports the value that raises
  none); `getMetadata`, `setMetadata` and rfd's `getAllMetadata`, seeded with the new `metadata`
  option; `listReplaceableDevices`; `getVersion` (`interfaces.<iface>.version`); `getLGWStatus`
  (only with `interfaces.<iface>.lgwStatus` - rfd 3.89.11 does not know it); `setInterfaceClock`
  (recorded in `sim.interfaceClocks`).
- TypeScript declarations: `sim.d.ts` (the `types` of the package), `sim.d.mts` for `sim.mjs` and
  `lib/faults.d.ts`, covering the options, the scenario API, the introspection calls and the
  description types. `npm test` type-checks them against a file that uses every export
  (`test/types/`), and a test fails when an option or scenario call is missing from them.
- `interfaces.<iface>.getServiceMessagesFault: true` answers `getServiceMessages` with
  `Invalid XML-RPC message`, as VirtualDevices, CUxD and hmipserver were seen to on 3.89.x.

## 1.2.0

- The README is rewritten for the test author (quick start, connecting a client, the scenario API
  grouped, recipes, the fixtures, what is measured and what is the simulator's model), and the
  changelog moved into this file.
- `data/fixtures/lab-2026-09.json`: the devices of four test systems with the paramset
  descriptions of their exact firmware, their direct links and radio modules - the CCU centrals,
  RPI-RF-MOD, HmIP-RFUSB, HmIP-HAP, HmIP-BBL, HMIP-WRC2, HmIP-PDT, HmIPW-DRAP/-DRI16/-DRS8,
  HM-CC-TC, HM-Sec-SC, HM-LC-Sw1-Pl-2 - anonymised. `tools/dump-ccu.js` makes such a fixture from
  any CCU (read only, anonymised unless told otherwise). A device file given to `--devices` brings
  its `links` and `bidcosInterfaces` along.
- The calls openccu-lite's daemon makes: `logLevel` (rfd and hs485d answer the level, 5 until set;
  hmipserver an empty string), `changeKey` (rfd, hmipserver; recorded in `sim.keyChanges`) and
  `refreshDeployedDeviceFirmwareList` (rfd, hmipserver; recorded in
  `sim.firmwareListRefreshes`), with the interfaces measured on a CCU with firmware 3.89.x.
- `init` keeps the path of an XML-RPC callback url (`http://host:port/cb/BidCos-RF`; the path used
  to end up in the port), takes `https://`, and identifies a registration by its url exactly, scheme
  included, as the interface processes do - an `init(url, '')` with another scheme no longer removes
  it. A url that is none is a fault.
- An XML-RPC request declared ISO-8859-1 is read as ISO-8859-1 instead of UTF-8.
- Device and radio health: `setReachable` (UNREACH, and STICKY_UNREACH on BidCos until a client
  clears it; `unreachWrites: 'fault'` answers writes with notReachable), `setLowBattery`,
  `setDutyCycle` and `setCarrierSense` (in `listBidcosInterfaces` and, on hmip, as the radio
  module's `DUTY_CYCLE_LEVEL`/`CARRIER_SENSE_LEVEL`), `offerFirmware` with the update states
  `updateFirmware`/`installFirmware` then walk through, and `schedule` for a timeline of scenario
  calls.
- Interface processes that misbehave: `stopInterface`, `startInterface` and `restartInterface`
  (forgetting the registered clients, or calling them back as rfd does after a restart),
  `interfaces.<iface>.startDelay`, `pong` and `pingDelay`, `injectFault` (delay, hang, fault,
  closed connection, for the next calls of a method) and `clearFaults`, and
  `listenerModel: 'measured'`: what hmipserver and rfd do with a callback server that hangs
  (hmipserver holds every client's events back, rfd stops answering). `getCallbackLog()` records
  every call to a client with its timing, `fireEvents()` sends bursts as `system.multicall` batches.
- The command line is usable out of process: every port may be `0`, `--ports-json <file|->`
  reports the ports once every server listens, `--config` and `--devices` load options and device
  files, `--wired-port`, `--tls` with `--tls-cert-out`, `--auth`, `--behavior-path`,
  `--no-behaviors`, and `--control-port` serves the scenario API over HTTP on the loopback. A taken
  port exits 1 with the address in the message. `behaviorPath: false` starts no behaviour scripts.
- An ENUM whose description gives `DEFAULT` as the index (1088 of the 5624 ENUMs in the bundled
  descriptions) started at `-1` instead of that index, so a thermostat's `FAULT_REPORTING` was a
  service message from the start.
- rfd and BidCos-Wired answer BIN-RPC and XML-RPC on the same port, as on a CCU, so a client
  that talks XML-RPC to rfd can be tested too; the callbacks follow the URL a client registered
  with, whichever protocol it registered over. With `tls` the XML-RPC half is HTTPS, BIN-RPC stays
  plain. `interfaces.<iface>.protocols` narrows a port to one of them.
- A device whose firmware has no paramset description uses the description of the nearest
  firmware of the same type and `VERSION` instead of answering `-2 Invalid device` for every
  channel `listDevices` reports; the bundled CCU virtual remote (`HM-RCV-50` 2.27.8,
  `BidCoS-RF:1..50`) works again. `paramsetFallback: false` switches it off,
  `sim.getMissingParamsetDescriptions()` lists what is not matched exactly (reported in #1 by
  @Hypnos3, cause found by @foxriver76).

## 1.1.0

- `setTempKey` on the BidCos interfaces: the passphrase a device is taught in with, applied to
  the pairings that follow; `sim.getTempKey(iface)` reads back what was set, an empty string
  clears it. No cryptography. hmipserver has no such method, so it faults with unknown-method
  there (Homematic Manager issue #20).
- Smoke detector teams on the BidCos interfaces: `listTeams` and `setTeam`. A channel with a
  `TEAM_TAG` is in the team its `TEAM` names, a pseudo device `*<serial>` whose team channel lists
  the members in `TEAM_CHANNELS`; `setTeam(channel, team)` moves it and deletes a team nobody is
  left in, `setTeam(channel, '')` puts it back into a team of its own, created like the one it
  left (`newDevices`, `deleteDevices`, `updateDevice` to the logic layers). The shape is rfd's
  as Homematic Manager read it from a CCU3; when rfd deletes and creates the team devices
  is the simulator's model, not a measurement.

## 1.0.0

- Node >= 20.19, `binrpc` ^4.2, `homematic-xmlrpc` ^2.0; `express`, `body-parser`, `request`,
  `async` and `yalm` removed. The ReGa mock runs on `node:http`, the CLI logs through `console`.
- Paramset state per device and channel for MASTER, VALUES, SERVICE and the link paramsets, with
  type, range, `VALUE_LIST` and `OPERATIONS` checks on every write.
- `CONFIG_PENDING` semantics, configurable per interface: `'hmip'` and `'bidcos'` are what the
  two interface processes of a CCU on firmware 3.89.8 were measured to do (Homematic Manager task
  6, 2026-09-05), `'strict'` and `'pending'` are the two hypotheses that measurement replaced.
  `getPoisonedChannels()` for the channel an unknown parameter destroyed.
- Fault codes and strings measured on the same firmware, hmipserver's as the default table and
  rfd's as `BIDCOS_FAULTS`.
- `data/fixtures/lab-devices.json`: an anonymised real `listDevices` of two CCUs, and the channel
  layouts in `tools/device-layouts.json` corrected from it.
- Links: `getLinks`, `getLinkPeers`, `getLinkInfo`, `setLinkInfo`, `addLink`, `removeLink`,
  `activateLinkParamset`, and link paramsets addressed by the peer's address.
- Interface and service methods: `rssiInfo`, `listBidcosInterfaces`, `setBidcosInterface`,
  `getServiceMessages`, `setInstallMode`/`getInstallMode` with scripted `newDevices`,
  `deleteDevice`, `replaceDevice`, `reportValueUsage`, `updateFirmware`, `installFirmware`,
  `clearConfigCache`, `restoreConfigToDevice`, `determineParameter`, `getDeviceDescription`,
  `getValue`, `system.methodHelp`, `system.multicall`.
- Fault responses on both transports, with an overridable fault table.
- VirtualDevices and CUxD servers, BidCos-Wired, optional TLS with a generated certificate and
  optional HTTP basic auth.
- ReGa mock with `getChannels`, `getValues`, rename/program scripts and a script log.
- Scenario API: `addDevice`, `removeDevice`, `fireEvent`, `setServiceMessage`, `scriptNewDevices`,
  `dropConnection`, `getWriteLog`, `getConfigPending`.
- `whenReady()`, port `0` support and `sim.ports`.
- Fixture generator `tools/fixtures-from-paramsets.js` and generated real device fixtures.
- ESLint 9 + Prettier, `node --test`, GitHub Actions on Node 20/22/24.

## 0.1.1 and earlier

`init`, `ping`, `system.listMethods`, `getParamsetDescription`, `listDevices`, `setValue`, events
through behaviour scripts, ReGa mock.
