# hm-simulator

[![NPM version](https://badge.fury.io/js/hm-simulator.svg)](http://badge.fury.io/js/hm-simulator)
[![CI](https://github.com/hobbyquaker/hm-simulator/actions/workflows/ci.yml/badge.svg)](https://github.com/hobbyquaker/hm-simulator/actions/workflows/ci.yml)
[![License][mit-badge]][mit-url]

> Simulates a Homematic CCU for automated tests

hm-simulator answers the RPC calls a CCU's interface processes answer (rfd, hmipserver,
BidCos-Wired, VirtualDevices, CUxD), keeps the devices and paramsets behind them, calls back into
the logic layers that registered, and imitates what the real processes were measured to do -
faults, `CONFIG_PENDING`, service messages, restarts, a callback server that hangs. An application
that talks to a CCU can be tested against it without one, in-process or as a separate process. It
is used by the tests of [node-red-contrib-ccu](https://github.com/rdmtc/node-red-contrib-ccu),
[hm2mqtt.js](https://github.com/hobbyquaker/hm2mqtt.js),
[Homematic Manager](https://github.com/hobbyquaker/homematic-manager) and
[matterbridge-homematic](https://github.com/hobbyquaker/matterbridge-homematic).

- [Quick start](#quick-start)
- [What is simulated](#what-is-simulated)
- [Connecting a client](#connecting-a-client)
- [Options](#options)
- [Scenario API](#scenario-api)
- [Recipes](#recipes)
- [Device data and fixtures](#device-data-and-fixtures)
- [Interface behaviour, measured](#interface-behaviour-measured)
- [ReGa mock](#rega-mock)
- [TLS and basic auth](#tls-and-basic-auth)
- [Behaviour scripts](#behaviour-scripts)
- [Command line](#command-line)
- [Upgrading from 0.x](#upgrading-from-0x)

## Quick start

Prerequisites: [Node.js](https://nodejs.org) >= 20.19.

```
npm install --save-dev hm-simulator
```

TypeScript declarations ship with the package (`sim.d.ts`, `sim.d.mts`, `lib/faults.d.ts`): the
options, the scenario API, the introspection calls and the description types are under the `HmSim`
namespace (`HmSim.Options`, `HmSim.DeviceDescription`, `HmSim.ParamsetDescription`, ...).

A test file with `node:test` - the same shape works with mocha (`before`/`after`) and vitest
(`beforeAll`/`afterAll`):

```js
const {before, after, test} = require('node:test');
const assert = require('node:assert/strict');
const HmSim = require('hm-simulator/sim.js'); // ESM: import HmSim from 'hm-simulator/sim.mjs'
const lab = require('hm-simulator/data/fixtures/lab-2026-09.json');

let sim;

before(async () => {
  sim = new HmSim({
    devices: structuredClone(lab.devices), // the simulator changes the lists it is given
    paramsetDescriptions: lab.paramsetDescriptions,
    links: structuredClone(lab.links),
    bidcosInterfaces: lab.bidcosInterfaces,
    behaviorPath: false, // no example behaviour scripts firing events of their own
    config: {listenAddress: '127.0.0.1', binrpcListenPort: 0, xmlrpcListenPort: 0, wiredListenPort: 0},
  });
  await sim.whenReady(); // every server listens; rejects when a port is taken
});

after(() => sim.close());

test('the code under test sees the blind actuator', async () => {
  // point the code under test at xmlrpc_bin://127.0.0.1:${sim.ports.rfd} (BidCos-RF)
  // and http://127.0.0.1:${sim.ports.hmip} (HmIP-RF)
  assert.equal(sim.getDevice('hmip', '00000000000004').TYPE, 'HmIP-BBL');
});
```

Port `0` lets the operating system pick a free port, so test files can run in parallel;
`sim.ports` (`rfd`, `hmip`, `wired`, `virtual`, `cuxd`) holds what it picked once `whenReady()`
resolved.

With Playwright, start it in a `globalSetup` and hand the ports to the application under test,
for example through the environment:

```js
// playwright.global-setup.js
const HmSim = require('hm-simulator/sim.js');
const lab = require('hm-simulator/data/fixtures/lab-2026-09.json');

module.exports = async () => {
  const sim = new HmSim({
    devices: structuredClone(lab.devices),
    paramsetDescriptions: lab.paramsetDescriptions,
    behaviorPath: false,
    config: {listenAddress: '127.0.0.1', binrpcListenPort: 0, xmlrpcListenPort: 0},
  });
  await sim.whenReady();
  process.env.CCU_RFD_PORT = String(sim.ports.rfd);
  process.env.CCU_HMIP_PORT = String(sim.ports.hmip);
  return () => sim.close(); // Playwright runs the returned function as the teardown
};
```

For code that cannot `require()` it - a daemon in another language, a spawned service - run the
[command line](#command-line) with `--ports-json -` and drive it through the control port.

## What is simulated

**Interfaces.** Each has its own devices, values, paramsets, links and service messages.

| Interface      | Protocol                        | Port on a CCU | Option (the CLI flag)                                                      |
| -------------- | ------------------------------- | ------------- | -------------------------------------------------------------------------- |
| rfd            | BIN-RPC and XML-RPC on one port | 2001          | `config.binrpcListenPort` (`--binrpc-port`), on when `devices.rfd` exists  |
| hmipserver     | XML-RPC                         | 2010          | `config.xmlrpcListenPort` (`--xmlrpc-port`), on when `devices.hmip` exists |
| BidCos-Wired   | BIN-RPC and XML-RPC on one port | 2000          | `config.wiredListenPort` (`--wired-port`), on when `devices.wired` exists  |
| VirtualDevices | XML-RPC, path `/groups`         | 9292          | `config.virtualListenPort` (`--virtual-port`)                              |
| CUxD           | BIN-RPC                         | 8701          | `config.cuxdListenPort` (`--cuxd-port`)                                    |
| ReGa           | HTTP, `rega.exe`                | 8181          | `rega` (`--rega-port`), see [ReGa mock](#rega-mock)                        |

rfd and BidCos-Wired answer **BIN-RPC and XML-RPC on the same port**, as on a CCU: a connection
that starts with the bytes `Bin` is BIN-RPC, anything else XML-RPC over HTTP.
`interfaces: {rfd: {protocols: ['binrpc']}}` narrows a port to one of them.

**Incoming RPC methods.**

|                  |                                                                                                                                                                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| session          | `init` (register and de-register a logic layer), `ping`, `system.listMethods`, `system.methodHelp`, `system.multicall`                                                                                                                                |
| devices          | `listDevices`, `getDeviceDescription`, `deleteDevice`, `replaceDevice`, `listReplaceableDevices`, `setInstallMode`, `setInstallModeWithWhitelist` (hmipserver), `getInstallMode`, `addDevice` (BidCos only), `getKeyMismatchDevice` (rfd, hmipserver) |
| paramsets        | `getParamsetDescription`, `getParamsetId`, `getParamset`, `putParamset`, `getValue`, `setValue`, `determineParameter`, `reportValueUsage`                                                                                                             |
| links            | `getLinks`, `getLinkPeers`, `getLinkInfo`, `setLinkInfo`, `addLink`, `removeLink`, `activateLinkParamset`                                                                                                                                             |
| interface        | `rssiInfo`, `listBidcosInterfaces`, `setBidcosInterface`, `getServiceMessages`, `setTempKey` (BidCos only), `changeKey` (rfd, hmipserver), `logLevel`, `getVersion`, `setInterfaceClock` (rfd, hmipserver), `getLGWStatus` (only when configured)     |
| metadata         | `getMetadata`, `setMetadata` (rfd, hs485d, hmipserver), `getAllMetadata` (BidCos only)                                                                                                                                                                |
| service messages | `suppressServiceMessages`, `getSuppressedServiceMessages` (hmipserver only)                                                                                                                                                                           |
| teams            | `listTeams`, `setTeam` (BidCos only): the smoke detector teams as rfd keeps them, pseudo devices `*<serial>`                                                                                                                                          |
| maintenance      | `clearConfigCache`, `restoreConfigToDevice`, `updateFirmware`, `installFirmware`, `refreshDeployedDeviceFirmwareList` (rfd, hmipserver)                                                                                                               |

Every write is checked against the paramset description (type, range, `VALUE_LIST`,
`OPERATIONS`) and answered the way the interface process answers it - see
[Interface behaviour, measured](#interface-behaviour-measured). `sim.methodNames()` lists the
methods.

**Outgoing RPC calls** to every registered logic layer: `listDevices`, `newDevices`,
`deleteDevices`, `updateDevice`, `replaceDevice`, `event` and `system.multicall`; after a restart
with remembered clients also `system.listMethods`. `replaceDevice(oldAddress, newAddress)` calls
the specification's `replaceDevice(interface_id, oldDeviceAddress, newDeviceAddress)` on the
clients, then `deleteDevices` with the old device's addresses (the simulator's model, not measured).

**What is not simulated:** the radio protocol and anything a device does on its own beyond what a
behaviour script or the scenario API makes it do and, with `deviceLogic`, its direct links, virtual
channels and week programs ([Devices acting on their own](#devices-acting-on-their-own)); firmware behaviour beyond the update states of
[Device and radio health](#device-and-radio-health); duty cycle and carrier sense beyond the
levels a test sets; HmIP groups and heating groups as hmipserver forms them (VirtualDevices serves
whatever devices it is given); the CCU's web UI and JSON-API (`/api/homematic.cgi`); openccu-lite's
own APIs; ReGa beyond the scripts listed under [ReGa mock](#rega-mock).

## Connecting a client

A logic layer registers with `init(url, interfaceId)` and removes itself with `init(url, '')`. The
url is `xmlrpc_bin://host:port` (or `binrpc://`) for BIN-RPC callbacks and `http://host:port/path`
or `https://…` for XML-RPC ones, whichever protocol the `init` itself came over. The path is kept,
so one callback server can serve several interfaces (`http://127.0.0.1:8184/cb/BidCos-RF`). As on
a CCU a registration is identified by its url exactly, scheme and path included:
`init('http://h:1', '')` does not remove `xmlrpc_bin://h:1`. A url that is none is a fault.

After the `init` the simulator calls the client back as the interface processes do:

1. `listDevices(interfaceId)` - what the client already knows;
2. `deleteDevices` for devices the client knows and the interface does not (or whose `VERSION`
   differs), then `newDevices` with the ones the client does not know. hmipserver sends **every**
   device again on every `init`, and so does the simulator on `hmip`;
3. from then on `event(interfaceId, address, datapoint, value)` for every change - several at once
   as `system.multicall` (`fireEvents`).

`ping(callerId)` answers with a `CENTRAL`/`PONG` event to every registered client on the BidCos
interfaces, and with nothing on hmipserver, as the real one (`interfaces.<iface>.pong` changes
that). A client that watches for events to arrive therefore has to treat HmIP differently.

`sim.dropConnection(iface)` is an interface process that restarts in an instant: every registered
client is forgotten and every open connection reset; nothing tells the client, which receives no
more events until it calls `init` again. `restartInterface()` and its siblings model slower and
more talkative restarts, see [Interface processes misbehaving](#interface-processes-misbehaving).

Strings: an XML-RPC request declared ISO-8859-1 (in the XML declaration or the Content-Type
header), as the interface processes speak it, is read as such, anything else as UTF-8; answers are
ISO-8859-1 as the processes send them (see [On the wire](#on-the-wire); UTF-8 with `xmlrpcStyle:
'plain'`). BIN-RPC strings go out as ISO-8859-1, as rfd sends them. An XML-RPC answer writes every
string untyped, as a bare `<value>2.6.0</value>` without `<string>` - in results, structs, arrays
and fault strings, as rfd, hs485d and hmipserver did on firmware 3.89.11 (measured); a client
decodes it the same, a check that matches the bytes sees what a CCU sends.

## Options

`new HmSim(options)`; everything is optional.

| option                     | default                                              |                                                                                               |
| -------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `devices`                  | `{rfd: {devices: []}, hmip: {devices: []}}`          | device descriptions per interface, `{<iface>: {devices: [...]}}`                              |
| `paramsetDescriptions`     | the bundled 8.4 MB `data/paramset-descriptions.json` | replaces the bundled descriptions, see [Device data and fixtures](#device-data-and-fixtures)  |
| `paramsetFallback`         | `true`                                               | a firmware without a description uses the nearest one; `false` for exact keys only            |
| `links`                    | `{}`                                                 | links per interface, `[{SENDER, RECEIVER, FLAGS, NAME, DESCRIPTION}]`                         |
| `bidcosInterfaces`         | one per interface                                    | what `listBidcosInterfaces` answers, per interface                                            |
| `serviceMessages`          | `{}`                                                 | extra service messages per interface, `[[address, datapoint, value]]`                         |
| `newDevices`               | `{}`                                                 | devices that appear when the install mode is switched on, `{<iface>: {devices, delay}}`       |
| `defaultRssi`              | `-65`                                                | what `rssiInfo` answers where a device has no RSSI datapoint                                  |
| `metadata`                 | `{}`                                                 | what `getMetadata` answers before any `setMetadata`, `{<iface>: {<address>: {<key>: value}}}` |
| `paramsets`                | `{}`                                                 | stored values to start with, `{<iface>: {<address>: {<MASTER\|VALUES\|SERVICE\|peer>: {}}}}`  |
| `paramsetIds`              | `{}`                                                 | what `getParamsetId` answers first, `{<iface>: {<address>: {<paramset>: id}}}`                |
| `deviceLogic`              | `false`                                              | [the devices act on their own](#devices-acting-on-their-own): links, virtual channels         |
| `config.listenAddress`     | all interfaces                                       | `'127.0.0.1'` in tests                                                                        |
| `config.binrpcListenPort`  | –                                                    | rfd                                                                                           |
| `config.xmlrpcListenPort`  | –                                                    | hmipserver                                                                                    |
| `config.wiredListenPort`   | –                                                    | BidCos-Wired, started when `devices.wired` exists                                             |
| `config.virtualListenPort` | off                                                  | VirtualDevices                                                                                |
| `config.virtualPath`       | `/groups`                                            | the path VirtualDevices answers on                                                            |
| `config.cuxdListenPort`    | off                                                  | CUxD                                                                                          |
| `interfaces`               | see below                                            | behaviour per interface, `{<iface>: {...}}`                                                   |
| `faults`                   | hmipserver's table                                   | overrides for the fault table, see [Fault codes](#fault-codes)                                |
| `behaviorPath`             | `behaviors/` of the package                          | directory with [behaviour scripts](#behaviour-scripts), `false` for none                      |
| `rega`                     | off                                                  | the [ReGa mock](#rega-mock)                                                                   |
| `tls`                      | off                                                  | `true` or `{key, cert}`, see [TLS and basic auth](#tls-and-basic-auth)                        |
| `auth`                     | off                                                  | `{username, password}`, HTTP basic auth                                                       |
| `log`                      | silent                                               | an object with `debug`, `info`, `warn`, `error` (`console` will do)                           |

**Per interface** (`interfaces: {hmip: {...}, rfd: {...}}`):

| option                         | default                                                                                           |                                                                                                                                                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `configPendingMode`            | `'hmip'` for `hmip`, `'bidcos'` for `rfd` and `wired`, `'strict'` for the rest                    | what a MASTER write does, see [CONFIG_PENDING](#config_pending)                                                                                                                                               |
| `configPendingOnWrite`         | `false`                                                                                           | raise `CONFIG_PENDING` for _every_ accepted MASTER write (implied by `'bidcos'` for every write that changes something)                                                                                       |
| `configPendingDelay`           | `0`                                                                                               | milliseconds after which a non-sticky `CONFIG_PENDING` clears itself: the device taking the configuration (measured: 160-180 s on a thermostat that transmits regularly, "until the door opens" on a contact) |
| `serviceMessagesEmptyAsString` | `false`                                                                                           | answer `getServiceMessages` with `''` instead of `[]` when nothing is pending, which is what rfd really does                                                                                                  |
| `protocols`                    | `['binrpc', 'xmlrpc']` for `rfd` and `wired`                                                      | what the port of a BidCos interface answers                                                                                                                                                                   |
| `listenerModel`                | `'isolated'`                                                                                      | `'measured'`: what the interface processes do with a callback server that hangs, see [below](#a-callback-server-that-hangs)                                                                                   |
| `deliveryTimeout`              | `10000`                                                                                           | `'measured'` BidCos only: a client that does not take a callback within this time is dropped                                                                                                                  |
| `pong`                         | `false` for `hmip`, `true` for the rest                                                           | whether `ping` sends the `CENTRAL`/`PONG` event                                                                                                                                                               |
| `pingDelay`                    | `0`                                                                                               | milliseconds between `ping` and its `PONG`                                                                                                                                                                    |
| `startDelay`                   | `0`                                                                                               | milliseconds after `whenReady()` until the port accepts connections: a process that starts late (`sim.ports` knows the port from the start)                                                                   |
| `unreachWrites`                | `'accept'`                                                                                        | what `setValue`/`putParamset` to an unreachable device answer: `'accept'`, or `'fault'` (`notReachable`). The simulator's model, not a measurement                                                            |
| `stickyWriteEvents`            | `true`                                                                                            | `false`: a client's `setValue`/`putParamset` on a sticky datapoint (`FLAGS & 16`, the acknowledgement of `STICKY_UNREACH`) sends no event, see [Device and radio health](#device-and-radio-health)            |
| `firmwareUpdateDelay`          | `0`                                                                                               | milliseconds per step of a firmware update                                                                                                                                                                    |
| `getServiceMessagesFault`      | `false`                                                                                           | answer `getServiceMessages` with the unknown-method fault (`Invalid XML-RPC message`), as VirtualDevices, CUxD and hmipserver were seen to on 3.89.x                                                          |
| `version`                      | `'2.6.0'` for `rfd`, `'3.89.11.20260919'` for `hmip`, `'UNDEFINED'` for `virtual`                 | what `getVersion` answers; the rest has no `getVersion` (hs485d has none: `-1 getVersion: unknown method name`)                                                                                               |
| `xmlrpcStyle`                  | `'hmipserver'` for `hmip` and `virtual`, `'xmlrpcpp'` for `rfd` and `wired`, `'plain'` for `cuxd` | the bytes of an XML-RPC answer, see [On the wire](#on-the-wire); `'plain'` is the simulator's answer until 1.6.0                                                                                              |
| `unknownMethodAnswer`          | `'empty'` for `hmip` and `virtual`, `'fault'` for the rest                                        | a method the interface does not have: the unknown-method fault, or an empty 200 as hmipserver and VirtualDevices answer it                                                                                    |
| `lgwStatus`                    | –                                                                                                 | BidCos only: what `getLGWStatus` answers; without it the method is unknown, as on rfd 3.89.11                                                                                                                 |
| `transmitterEventDelay`        | `false`                                                                                           | with `deviceLogic`: an output's transmitter reports after its `EVENT_DELAY_VALUE` × `EVENT_DELAY_UNIT` (measured: ~3 s on an HmIPW-DRS8), not at once                                                         |
| `deviceLogic`                  | the `deviceLogic` option                                                                          | the devices of this interface act on their own, see [Devices acting on their own](#devices-acting-on-their-own)                                                                                               |

## Scenario API

What a test calls on the simulator to make things happen and to look at what happened. The same
calls are available over HTTP on the [control port](#the-control-port).

**Devices**

```js
sim.addDevice('rfd', device, channel0, channel1); // pairs a device: newDevices to the clients
sim.removeDevice('rfd', 'LAB0000002'); // deleteDevices, with its values and links
sim.scriptNewDevices('rfd', [device, channel0, channel1], 500); // appear 500 ms after setInstallMode
sim.getDevice('rfd', 'LAB0000002:1'); // the description, false when unknown
// a device that holds another system's key: the next install mode hears it (getKeyMismatchDevice
// names it) until setTempKey('their-key') lets it pair; addDevice('LAB0000009') does the same
sim.scriptKeyMismatch('rfd', 'LAB0000009', {key: 'their-key', devices: [device, channel0, channel1]});
// an HmIP device in factory state asks the next install mode to join; with a whitelist whose LOCAL
// key is not its key it is declined, and stays in reach for the next one
sim.scriptInclusion('hmip', '3014F711A000000000000088', {
  key: '00112233445566778899AABBCCDDEEFF',
  devices: [hmipDevice],
});
// a pairing that fails for another reason: the key server refuses it ('key-server', result
// 'rejected'), is not reached ('unreachable', 'aborted'), or the type is unknown ('unsupported')
sim.scriptInclusion('hmip', '3014F711A000000000000089', {refuse: 'key-server', devices: [hmipDevice]});
sim.getInclusions('hmip'); // [{sgtin, result: 'paired' | 'declined' | 'ignored' | 'rejected' | …, ts}]
sim.getInstallWhitelist('hmip'); // the open install mode's [{ADDRESS, KEY_MODE, KEY}], [] without one
sim.removeInclusion('hmip', '3014F711A000000000000089'); // out of reach again (all without an SGTIN)
sim.getInstallModeLog('rfd'); // every setInstallMode call: [{on, time, mode, address, ts}]
```

**Values and events**

```js
sim.fireEvent('rfd', 'LAB0000002:1', 'STATE', true); // one event, not checked against the description
sim.fireEvents('hmip', [[address, 'LEVEL', 0.5], ...], {batch: 10}); // a burst as system.multicall
sim.setValue('rfd', 'LAB0000002:1', 'STATE', true, {internal: true}); // the device reports a value
sim.values.rfd['LAB0000002:1'].VALUES.STATE; // the stored state: VALUES, MASTER, LINKS per channel
sim.api.emit('setValue', 'rfd', 'LAB0000002:1', 'STATE', true); // as a behaviour script does
```

**Devices acting on their own** (with `deviceLogic`, see [below](#devices-acting-on-their-own))

```js
sim.setValue('hmip', 'HmIP-RCV-1:45', 'PRESS_SHORT', true); // a virtual key: its links run in the receivers
sim.setValue('rfd', 'LAB0000003:1', 'STATE', true, {internal: true}); // a contact opens: condition value 200
sim.sendCondition('rfd', 'LAB0000003:1', 120); // a condition telegram with a value of the test's choosing
sim.setValue('hmip', '00000000000014:3', 'STATE', true); // B of an output: the transmitter :1 reports A o B o C
sim.getOutputs('hmip', '00000000000014'); // [{transmitter, family, channels: [{letter, rule, level}], level}]
sim.fireWeekProgramEntry('hmip', '00000000000014:33', 1); // entry 01 now: its level on its target channels
sim.runWeekPrograms('hmip', new Date(2026, 11, 14, 8, 24)); // the entries due then, as the clock fires them
```

**Service messages, device and radio health**

```js
sim.setServiceMessage('rfd', 'LAB0000002:0', 'STICKY_UNREACH', true);
sim.setReachable('hmip', '00000000000004', false); // UNREACH (+ STICKY_UNREACH on BidCos)
sim.setLowBattery('rfd', 'LAB0000003', true); // LOWBAT or LOW_BAT, whichever :0 has
sim.setDutyCycle('rfd', 42); // listBidcosInterfaces' DUTY_CYCLE
sim.setCarrierSense('hmip', 8); // and CARRIER_SENSE_LEVEL on the radio module's :0
sim.offerFirmware('hmip', '00000000000004', '1.2.0'); // a firmware update becomes available
```

**Interface processes**

```js
await sim.dropConnection('rfd'); // restart in an instant, clients forgotten
await sim.stopInterface('hmip'); // the port refuses connections
await sim.startInterface('hmip', {forgetClients: true});
await sim.restartInterface('rfd', {downMs: 2000, forgetClients: false});
sim.injectFault({iface: 'rfd', method: 'setValue', fault: 'notReachable', times: 1});
sim.clearFaults();
```

**Time**

```js
await sim.schedule([{at: 1000, call: 'setReachable', args: ['rfd', 'LAB0000002', false]}]);
```

**Introspection**

```js
sim.getWriteLog(); // every accepted putParamset: [{iface, address, paramset, values, rejected, ts}]
sim.getConfigPending('rfd'); // [{address, sticky}]
sim.setConfigPending('rfd', 'LAB0000002', {sticky: true}); // pending until cleared, whatever configPendingDelay
sim.clearConfigPending('rfd', 'LAB0000002'); // the device took its configuration
sim.getPoisonedChannels('hmip'); // channels whose stored MASTER has a parameter they do not have
sim.getMissingParamsetDescriptions(); // [{iface, key, usedKey}]; empty: the fixture is complete
sim.getCallbackLog(); // every call to a client: [{iface, client, method, sentAt, answeredAt, error}]
sim.getTempKey('rfd'); // what setTempKey set
sim.getInstallMode('rfd'); // seconds of install mode left
sim.getPendingDeletes('rfd'); // deletes deferred with DELETE_FLAG_DEFER: [{address, flags}]
sim.keyChanges; // every changeKey: [{iface, key, ts}]
sim.firmwareListRefreshes; // every refreshDeployedDeviceFirmwareList: [{iface, ts}]
sim.interfaceClocks; // every setInterfaceClock: [{iface, utc, offset, ts}]
sim.metadata; // what setMetadata stored: {<iface>: {<address>: {<key>: value}}}
sim.ports; // {rfd, hmip, wired, virtual, cuxd, ...}: the ports once whenReady() resolved
sim.regaSim.scripts; // every script the ReGa mock received
```

### Device and radio health

- A datapoint the `:0` channel's description has is stored and sent as the description says, and
  counts as a service message by its `FLAGS`; one it does not have is sent as an event and raised
  with `setServiceMessage`. `STICKY_UNREACH` stays after the device is back until a client writes
  it `false`, as rfd does. A write to an unreachable device is accepted unless `unreachWrites` is
  `'fault'`.
- That acknowledgement is answered with the channel's events, like every other write. On rfd
  3.89.11 a registered client got **no** event when another client wrote `STICKY_UNREACH` `false`
  (observed once, from the receiving client's log; a second measurement is pending): the
  interface option `stickyWriteEvents: false` models that - a client's write to a datapoint with
  the sticky flag (`FLAGS & 16`) changes the value and sends nothing, so only a read finds it
  acknowledged. Use it to test that a client does not wait for an event that never comes. The
  default stays `true` until the measurement is repeated.
- The radio module is the HmIP device whose address is the last 14 characters of the interface's
  address in `listBidcosInterfaces` (its SGTIN), or a device of a radio module's type
  (`RPI-RF-MOD`, `HmIP-RFUSB`); without one only `listBidcosInterfaces` changes.
- `offerFirmware` sets `AVAILABLE_FIRMWARE` and `UPDATABLE` (`1`, `true` where the description
  holds a boolean) in the device description and `UPDATE_PENDING` on `:0`, and sends
  `updateDevice`. On HmIP it sets `FIRMWARE_UPDATE_STATE: 'NEW_FIRMWARE_AVAILABLE'` as well, and
  `updateFirmware`/`installFirmware` then walk it through `DO_UPDATE_PENDING`, `PERFORMING_UPDATE`
  and `UP_TO_DATE` (an `updateDevice` each, one step per `firmwareUpdateDelay`) and set `FIRMWARE`
  at the end. rfd and hs485d have no `FIRMWARE_UPDATE_STATE`: there the update sets `FIRMWARE`
  after three steps' time. Without an offer they only record the call. The state names are the
  RPC specification's; the timing is the simulator's model.
- The install mode: `setInstallMode(on, time, mode)` is recorded (`getInstallModeLog`). Mode 2
  resets the MASTER paramsets of the devices that join in it (what the simulator stored and what
  `paramsets` seeded for them). The temporary key of `setTempKey` lasts until the install mode
  ends - switched off, run out, or the interface restarted.
- `schedule` runs any scenario call on the simulator's timer (`at` in milliseconds from now) and
  resolves with the results; `close()` cancels what did not run yet.

### Interface processes misbehaving

For the code that has to survive an interface process that restarts, starts late, answers slowly or
not at all - reconnects, re-inits, watchdogs, init retries:

```js
sim.injectFault({iface: 'rfd', method: 'init', times: 3, fault: 'unknownInstance'});
sim.injectFault({iface: 'hmip', method: '*', delayMs: 1500}); // answer late
sim.injectFault({method: 'getValue', hang: true}); // never answer
sim.injectFault({method: 'listDevices', closeSocket: true}); // close the connection instead
```

- **Restarts.** With `forgetClients: true` (the default) a restarted process has forgotten every
  registered client: no events until the client calls `init` again. With `forgetClients: false`
  it remembers them and calls each back as rfd does when it starts with its handlers file:
  `system.listMethods` (BidCos), `listDevices`, `newDevices`/`deleteDevices` - calls the client did
  not ask for, which is how it can tell that the process restarted.
- **Late start.** `interfaces: {hmip: {startDelay: 5000}}` binds the port and refuses connections
  until the delay is over.
- **Injected faults** apply to the next `times` calls (default 1; `Infinity` or `-1` until
  `clearFaults()`) of `method` (`'*'` for any) on `iface` (every interface when omitted), over both
  transports. `fault` is a key of the fault table or `{faultCode, faultString}`; `delayMs` can be
  combined with the others.
- **The callback log** lists every call the simulator made to a client with when it was sent and
  answered, so a test can assert that its callback server answers fast.

## Recipes

Each assumes the quick start's `sim` with the lab fixture (`LAB0000002` is its HM-LC-Sw1-Pl-2,
`LAB0000003` the HM-Sec-SC, `00000000000004` the HmIP-BBL) and a client of the code under test
registered on the interface.

**A device goes unreachable and comes back.**

```js
sim.setReachable('rfd', 'LAB0000002', false); // events UNREACH true, STICKY_UNREACH true on :0
sim.setReachable('rfd', 'LAB0000002', true); // UNREACH false; STICKY_UNREACH stays
// the client acknowledges: setValue('LAB0000002:0', 'STICKY_UNREACH', false) over RPC
```

**A sticky service message.** `sim.setServiceMessage('hmip', '00000000000004:0', 'CONFIG_PENDING',
true)` sends the event, and `getServiceMessages` lists it until it is set `false` the same way.

**A device is paired.**

```js
sim.scriptNewDevices('rfd', [device, channel0, channel1], 500);
// the code under test calls setInstallMode(true, 60) - 500 ms later the clients get newDevices
```

or without the install mode, `sim.addDevice('rfd', device, channel0, channel1)`.

**The interface process restarts.** `await sim.dropConnection('hmip')`, then assert that the code
under test calls `init` again; `await sim.restartInterface('rfd', {downMs: 3000, forgetClients:
false})` for a restart it has to notice from the callbacks.

**CONFIG_PENDING after a MASTER write.** With `interfaces: {rfd: {configPendingDelay: 2000}}`, a
`putParamset('LAB0000003', 'MASTER', {CYCLIC_INFO_MSG: true})` of the code under test raises
`CONFIG_PENDING` on `LAB0000003:0` (an event, and `sim.getConfigPending('rfd')`), and 2 s later it
clears, as when the device took the configuration.

**What was written.**

```js
const writes = sim.getWriteLog().filter((entry) => entry.address === 'LAB0000003');
assert.deepEqual(writes.at(-1).values, {CYCLIC_INFO_MSG: true});
```

**A smoke detector team.** Give the smoke channels of HM-Sec-SD-2 devices a `TEAM`
(`'*<serial of the team>:1'`) and `TEAM_TAG: 'smoke_detector'`, and the team as a device of its own
(`ADDRESS: '*<serial>'`, `TYPE: 'HM-Sec-SD-2-Team'`) whose team channel lists the members in
`TEAM_CHANNELS`. `listTeams` answers the team devices, `setTeam(channel, team)` moves a detector
and deletes a team nobody is left in, `setTeam(channel, '')` gives it a team of its own - with
`newDevices`, `deleteDevices` and `updateDevice` to the clients. The shape is rfd's as read from a
CCU3; when rfd deletes and creates the team devices is the simulator's model.

## Device data and fixtures

**What ships.** Without `devices` the library starts with no devices; the [command line](#command-line)
loads the historical lists `data/devices-rfd.json` (only the CCU's own `HM-RCV-50`, firmware
2.27.8, `BidCoS-RF:0..50`) and `data/devices-hmip.json` (six HmIP devices of 2017: HMIP-eTRV,
HMIP-PS, HMIP-SWDO, HMIP-WTH, HmIP-SMI and a radio module). Without `paramsetDescriptions` both use
`data/paramset-descriptions.json` (1890 descriptions). These stay as they are for compatibility;
**tests should use a fixture**:

| File                                 | What                                                                                                                                                                              |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data/fixtures/lab-2026-09.json`     | real devices of four test systems with the descriptions of their exact firmware, links and radio modules - the recommended one                                                    |
| `data/fixtures/devices.json`         | generated from node-red-contrib-ccu's `paramsets.json`: real descriptions, synthesised channel indexes - HmIP-PDT, HmIPW-DRS8, HmIPW-DRI16, HmIPW-DRAP, HM-LC-Sw1-Pl, HM-CC-RT-DN |
| `data/fixtures/hmip-wired.json`      | an HmIP-Wired distribution board: HmIPW-DRBL4, HmIPW-DRI32, HmIPW-DRI16, HmIPW-WRC6, links to the DRBL4 with the LINK paramsets the WebUI writes                                  |
| `data/fixtures/universal-light.json` | the `UNIVERSAL_LIGHT_RECEIVER` devices HmIP-RGBW and HmIP-DRG-DALI with hmipserver's descriptions                                                                                 |
| `data/fixtures/lab-devices.json`     | a real `listDevices` of two CCUs on firmware 3.89.8 (2026-09-05), no descriptions of its own - pass the ones of `devices.json` or the bundled set alongside                       |

**`data/fixtures/lab-2026-09.json`**: four test systems (openccu-lite, the interface processes of
OpenCCU 3.89.11) dumped with `tools/dump-ccu.js` on 2026-09-29 and merged - `listDevices`, the
paramset descriptions of exactly the firmware every device runs (MASTER, VALUES, SERVICE, LINK;
`getMissingParamsetDescriptions()` is empty without the fallback), the direct links and
`listBidcosInterfaces`:

| Interface    | Device types                                                                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| BidCos-RF    | HM-RCV-50 (the central, `BidCoS-RF:0..50`), HM-CC-TC, HM-Sec-SC, HM-LC-Sw1-Pl-2; five radio interfaces (types `CCU2`, `USB Interface`, `HMLGW2`)                               |
| BidCos-Wired | HMW-RCV-50 (the central only)                                                                                                                                                  |
| HmIP-RF      | HmIP-RCV-50 (the central), the radio modules RPI-RF-MOD and HmIP-RFUSB (twice), HmIP-HAP, HmIP-BBL, HMIP-WRC2 (three firmwares), HmIP-PDT, HmIPW-DRAP, HmIPW-DRI16, HmIPW-DRS8 |

Links: WRC2s on the PDT, the BBL and a DRS8 channel, the PDT's and the BBL's internal links, and
the Sw1's one on BidCos-RF. A real hmipserver lists one radio module; the merged set lists three,
and `listBidcosInterfaces` names the first as the HmIP radio (its `ADDRESS` is `3014F711A0` + that
module's device address, as on a CCU). Serials are anonymised consistently in their own shape -
BidCos `LAB0000001`, HmIP `00000000000004` - link names are empty, and nothing else is changed.
Real hardware's oddities stay: the CCU's own `HmIP-RCV-50` sends a trailing **empty string** in
`CHILDREN`, for instance. Two additions by hand: `paramsets` gives the HM-CC-TC a week profile a
week editor accepts (the descriptions' defaults leave the end times of slots 3 to 24 at 0, below
`MIN`; pass `paramsets: lab.paramsets` to the constructor, `--devices` takes it along), and the
descriptions of a VirtualDevices heating group for a test that adds one with
`addDevice('virtual', …)`: `HmIP-HEATING` firmware 2.0.0, `VERSION` 131072, as a group made today
is described (measured on openccu-lite 2.3.0, firmware base 3.89.14) - channels 0 `MAINTENANCE`, 1
`HEATING_CLIMATECONTROL_TRANSCEIVER`, 2 `HEATING_CLIMATECONTROL_SWITCH_TRANSMITTER` (MASTER only), 3
`ROTARY_HANDLE_TRANSCEIVER`, 4 `SWITCH_TRANSMITTER`, 5 `KEY_TRANSCEIVER` (MASTER only), 6
`CLIMATECONTROL_FLOOR_TRANSCEIVER` (VALUES only), the device's own MASTER empty - and the older
firmware 1.0.0, `VERSION` 65536, with channels 0 to 5 alone, which groups made earlier keep. A group
of another firmware, `VERSION` or channel type has no description and answers `''`. The file is also a device file for the command line (`--devices`; add
`--wired-port 0` or a port for BidCos-Wired).

**`data/fixtures/hmip-wired.json`**: a wired blind actuator HmIPW-DRBL4 (firmware 1.6.0, four
channels run as shutters), the input modules HmIPW-DRI32 (1.2.2) and HmIPW-DRI16 (1.4.6, as in
`lab-2026-09.json`) with their inputs in key mode, and the wall button HmIPW-WRC6 (1.0.8). The
descriptions of the DRBL4, DRI32 and WRC6 are hmipserver's answers as
[pydevccu](https://github.com/danielperna84/pydevccu) (MIT) recorded them. Five links go to the
DRBL4, and their `paramsets` hold what the CCU's WebUI writes for the profile chosen - the presets
of its easymode file (`SHUTTER_VIRTUAL_RECEIVER/MULTI_MODE_INPUT_TRANSMITTER_1.tcl` and
`…/KEY_TRANSCEIVER.tcl`, the first value where it lists several) on the description's defaults. The
WebUI is eQ-3's current source, except for one link made the way the WebUI of firmware 3.87 made it:
its shutter profiles still wrote `LONG_PROFILE_ACTION_TYPE` 5 for the long press, where the current
one writes 1 (changed in June 2026), so a CCU keeps links of both kinds.

| Sender     | Receiver    | Profile                                     |
| ---------- | ----------- | ------------------------------------------- |
| DRI32 `:1` | DRBL4 `:2`  | 3, "open / closed & up / down"              |
| DRI32 `:2` | DRBL4 `:3`  | 3, "open / closed & up / down" (WebUI 3.87) |
| DRI16 `:1` | DRBL4 `:6`  | 1, "open / up"                              |
| WRC6 `:1`  | DRBL4 `:10` | 3, "open / closed & up / down"              |
| WRC6 `:2`  | DRBL4 `:14` | 4, "move to position"                       |

Pass the four properties (`devices`, `paramsetDescriptions`, `links`, `paramsets`) to the
constructor, or the file to `--devices`. `tools/fixture-hmip-wired.js` builds it from a pydevccu
package and an OpenCCU-Base checkout.

**`data/fixtures/universal-light.json`**: the two HmIP devices with `UNIVERSAL_LIGHT_RECEIVER`
channels - an LED controller HmIP-RGBW (firmware 1.0.52; channel 0, the receivers 1 to 4, the week
profile 5) and a DALI gateway HmIP-DRG-DALI (1.4.8; channel 0, the receivers 1 to 48 - 1 to 32 the
DALI devices, 33 to 48 the DALI groups - and the week profile 49), with hmipserver's descriptions as
[pydevccu](https://github.com/danielperna84/pydevccu) (MIT) recorded them; they are in the bundled
descriptions as well. The simulator keeps one description per channel type, the first channel's:
the RGBW's channels 2 to 4 start with `UNIVERSAL_LIGHT_MAX_CAPABILITIES` `INACTIVE` as on the device
(seeded in `paramsets`), and the DALI group channels carry the 16 `DALI_*` device parameters the
real ones lack. pydevccu recorded no description of the RGBW's own `SERVICE` paramset (it answers
`''`). Pass `devices`, `paramsetDescriptions` and `paramsets` to the constructor, or the file to
`--devices`. `tools/fixture-universal-light.js` builds it from a pydevccu package.

**How descriptions are found.** A description is looked up by
`<interface>/<type>/<firmware>/<version>/<channel type>/<paramset>`, and a device reports the
firmware it runs - which a description set often does not have. Such a device uses the description
of the **nearest firmware** of the same type and `VERSION`: the highest one at or below its own,
else the lowest one above it; firmware compared numerically part by part, a trailing build date
(`3.41.11.20181222`) last. Each substitution is logged once at `warn`. A type with no description
at all answers `-2` for its paramsets. `paramsetFallback: false` keeps the exact keys only, and
`sim.getMissingParamsetDescriptions()` lists every paramset a device announces in `PARAMSETS`
without an exact description, with the key used instead (`usedKey`, `null` when there is none):

```js
assert.deepEqual(sim.getMissingParamsetDescriptions(), []); // the fixture is complete
```

**Making a fixture from a CCU.** `tools/dump-ccu.js` (in the repository, not in the package):

```
node tools/dump-ccu.js --rfd xmlrpc_bin://127.0.0.1:2001 --hmip xmlrpc://127.0.0.1:2010 \
    --virtual xmlrpc://127.0.0.1:9292/groups --out my-ccu.json
```

Every interface may be given more than once to merge several systems; `--types` keeps only the
device types listed, `--keep-serials` switches the anonymisation off, `--help` lists the rest. It
only reads (`listDevices`, `getParamsetDescription`, `getLinks`, `listBidcosInterfaces`), and it
refuses to write a file in which anything shaped like a serial, an HmIP address or an SGTIN is left
that it did not put there itself. The rest of a CCU's identity - host names, addresses, keys - is
never read.

**Making a fixture from descriptions.** `tools/fixtures-from-paramsets.js` builds devices from a
paramset description dump: node-red-contrib-ccu writes every description it ever read into
`paramsets.json` in its Node-RED user directory (and its repository carries one), keyed the same
way.

```
node tools/fixtures-from-paramsets.js --source ../node-red-contrib-ccu/paramsets.json \
    --types HmIP-PDT,HM-LC-Sw1-Pl --out data/fixtures/devices.json
node tools/fixtures-from-paramsets.js --source ../node-red-contrib-ccu/paramsets.json --list
```

A device's `RX_MODE` comes from `tools/rx-modes.json`, what the interface processes answered for that
type (the lab dump, else the descriptions pydevccu recorded); a type missing there is guessed with a
warning. hmipserver's `RX_MODE` is loose - 0 on mains actuators, 3 or 4 on battery devices, 12 on
HmIP-Wired - so a client that tells a battery device from a mains one looks at `LOW_BAT` instead.

Such a dump knows the channel _types_ of a device but never their _indexes_, so the channel layout
comes from `tools/device-layouts.json`. An entry with a `channels` list is the real layout of the
hardware, read from a `listDevices` dump (HmIP-PDT, HmIP-WRC2, HmIPW-DRS8, HmIPW-DRI16, HmIPW-DRAP,
HM-CC-TC, HM-Sec-SC); everything else is synthesised from `order` and `counts` - consistent within
a fixture, not guaranteed to match the hardware. **A device type** is added with an entry there and
a run of the generator, or, better, by dumping a CCU that has one.

## Interface behaviour, measured

Where the simulator imitates an interface process, this says whether the shape was measured on a
CCU or is the simulator's model. The measurements were made for Homematic Manager
on CCUs with firmware 3.89.8 and 3.89.x.

### Direct links

rfd (firmware 3.89.11, 2026-09-30) answers `getLinks("", flags)` - the list of all links - with
`FLAGS: 1` (`SENDER_BROKEN`) on every **device-internal** link: a relay's own button on the relay
(`:1` → `:1`), a dimmer's channel on its virtual channels. The link works; the bit carries no
information there. Asked for one address, `getLinks("ABC0000001:1", 0)` and `getLinks("ABC0000001",
0)` answer the same link with `FLAGS: 0`, and `getLinkPeers` names the own channel once. The simulator
does the same on `rfd`: `addLink` stores `FLAGS: 0`, the unfiltered list adds bit 1 to internal links
(seeded flags are kept and or-ed), the filtered one reports what is stored. hmipserver is not
measured and reports the stored flags.

`getLinkPeers` of a **device** address (measured 2026-10-02, 3.89.11): rfd refuses it with `-1
Failure`; hmipserver answers the channels' peer lists one after the other, so a peer linked with two
of the channels is named twice. The simulator does the same: on `rfd` the `notSupported` entry of the
fault table in force (`-1 Generic error` under hmipserver's default table, `-1 Failure` under
`FAULT_TABLES.bidcos`), on every other interface the channels' lists in channel order.

### Devices acting on their own

With `deviceLogic` (the option, `interfaces.<iface>.deviceLogic`, or `--device-logic`) the devices
do what the interface process told them; without it, as before, links and LINK paramsets are only
stored.

**Direct links run.** When a sender channel fires, every link with that sender runs in its
receiver by the receiver's LINK paramset for the sender:

- a key press: `setValue(PRESS_SHORT | PRESS_LONG | PRESS_LONG_START | PRESS_CONT, true)` on a key
  or a virtual key (HmIP-RCV-50, HM-RCV-50, HMW-RCV-50), by a client over RPC or by the device
  (`{internal: true}`, a behaviour script, the control port); `PRESS_SHORT` runs the `SHORT_`
  profile, the others the `LONG_` one. `activateLinkParamset(receiver, sender, long)` runs the
  profile the same way;
- a sensor's condition telegram: a device-reported change of `STATE` (a contact, a rotary handle,
  an input), `MOTION` or `PRESENCE_DETECTION_STATE` on a link sender. The condition value is the
  simulator's model: `false`/closed 0, `true`/open 200, an enum spread over 0..200 (a rotary
  handle's closed/tilted/open 0/100/200), a level 0..1 as 0..200; `sendCondition` sends any value.

The receiver follows its profile:

- the action type: inactive; jump (`PROFILE_ACTION_TYPE_JUMP`, `JUMP_TO_TARGET`); toggle; toggle
  to the sender's press counter (`TOGGLE_TO_COUNTER`, `TOGGLE_INV_TO_COUNTER`,
  `PROFILE_ACTION_TYPE_TOGGLE_DRIVE_COUNTER`); drive or dim up and down (`DRIVE_UP`, `UPDIM`, ...)
  one `DIM_STEP` per press within `DIM_MIN_LEVEL`..`DIM_MAX_LEVEL`, to the end without a
  `DIM_STEP`; `TOGGLE_DRIVE_LAST_DIR` and `TOGGLEDIM` reverse on every press;
- the jump table `JT_ON`/`JT_OFF` of the receiver's state, reduced to where it comes to rest: the
  delays and ramps are skipped, `ON_DELAY`, `RAMP_ON`, `ON`, `REFON` end in on, the `OFF` ones in
  off, `NOP` does nothing;
- for a condition telegram the condition table `CT_ON`/`CT_OFF` of the receiver's state against
  `COND_VALUE_LO`/`COND_VALUE_HI` first: the jump is taken only where the value passes;
- on: `STATE` true, or `LEVEL` = `ON_LEVEL` (1.005, "old level", is the level before the last
  off); off: `STATE` false or `LEVEL` = `OFF_LEVEL`; a blind's `LEVEL_2` from
  `ON_LEVEL_2`/`OFF_LEVEL_2` (1.01 leaves it); `ON_TIME` (BidCos seconds, HmIP factor × base; 31 h
  is permanent) switches off again on the simulator's clock.

The receiver's new value is stored and sent as an event like any device report. Measured
(2026-12-11, hmipserver of openccu-lite 2.2.0, an HmIPW-DRS8 and the HmIP-RCV-50's keys): a new
key link (`addLink` with nothing written) toggles (`SHORT_JT_ON` `OFF_DELAY`, `SHORT_JT_OFF`
`ON_DELAY`, the descriptions' defaults); two senders on one channel do not combine, the last
telegram wins; every relayed `PRESS_LONG` is a press of its own, one dim step, and the toggle-dim
profile reverses on each. The rest - the condition values, the reduced jump table, `OFF_TIME`,
`ON_TIME_MODE` and the `ELSE_` profiles, which are not simulated - is the simulator's model.

**Virtual channels combine.** An HmIP or HmIPW output is a `*_TRANSMITTER` channel followed by
three `*_VIRTUAL_RECEIVER` channels A, B, C, found by type, never by number. At every level change
of one of them (`LEVEL`, `LEVEL_2`, `STATE`: a client's `setValue`, a link, a week program, a device
report) the transmitter reports `(((0 o A) o B) o C)`, each `o` the `LOGIC_COMBINATION` of the
channel on its right (`LOGIC_COMBINATION_2` for a blind's `LEVEL_2`), with the 17 rules:

| rule              | `r o x`                                | rule                | `r o x`               |
| ----------------- | -------------------------------------- | ------------------- | --------------------- |
| `LOGIC_INACTIVE`  | `r`                                    | `LOGIC_PLUS`        | `min(1, r + x)`       |
| `LOGIC_OR`        | `max(r, x)`                            | `LOGIC_MINUS`       | `max(0, r - x)`       |
| `LOGIC_AND`       | `min(r, x)`                            | `LOGIC_MUL`         | `r * x`               |
| `LOGIC_XOR`       | `x` if `r` = 0, `r` if `x` = 0, else 0 | `LOGIC_PLUSINVERS`  | `min(1, r + (1 - x))` |
| `LOGIC_NOR`       | `1 - max(r, x)`                        | `LOGIC_MINUSINVERS` | `max(0, r - (1 - x))` |
| `LOGIC_NAND`      | `1 - min(r, x)`                        | `LOGIC_MULINVERS`   | `r * (1 - x)`         |
| `LOGIC_ORINVERS`  | `max(r, 1 - x)`                        | `LOGIC_INVERSPLUS`  | `1 - min(1, r + x)`   |
| `LOGIC_ANDINVERS` | `min(r, 1 - x)`                        | `LOGIC_INVERSMINUS` | `1 - max(0, r - x)`   |
|                   |                                        | `LOGIC_INVERSMUL`   | `1 - r * x`           |

Levels are 0..1 (a switch 0 or 1), the result rounded to 0.5 %; a rule the value list does not have
counts as `LOGIC_OR`, the default. These are the formulas of homematic-device-config's engine, whose
conformance cases (`test/data/hdc-virtual-cases.json`: every rule at six level pairs, eQ-3's
worked example A 70 % OR, B 25 % NOR, C 80 % ANDINVERS = 20 %) the tests run against the
simulated devices. Measured on an HmIPW-DRS8 (2026-12-11): `((0 o A) o B) o C` on a switch (0 AND A
is off; C on ANDINVERS blocks; XOR of two on is off); **a changed rule applies at the next level
change** of one of the three channels, not at once, and a write of the level a channel already has
is no change (sending A's level again does not apply a new rule); each channel holds one state; the transmitter
reports late, after its `EVENT_DELAY_*` (`transmitterEventDelay`; at once by default). A BidCos
dimmer combines its real `DIMMER` channel and its `VIRTUAL_DIMMER` channels the same way (an
inference from the device files); no channel reports that output, `getOutputs` does.

**Week programs run.** A `*_WEEK_PROFILE` channel's entries `NN_WP_*` (MASTER) fire on the
simulator's clock, checked once a minute in local time: the weekday bit (`WP_WEEKDAY`, bit 0 Sunday
… bit 6 Saturday), `WP_CONDITION` `FIXED`, `WP_FIXED_HOUR`:`WP_FIXED_MINUTE`. An entry sets
`WP_LEVEL` (a switch on above 0; `WP_LEVEL_2` on a blind, 1.01 leaves it) on every virtual channel
whose bit is set in `WP_TARGET_CHANNELS`: **bit n is the device's n-th virtual channel in channel
order** (measured on the DRS8: `:2` bit 0 … `:6` bit 3, `:7` bit 4). A duration short of permanent
(`WP_DURATION_FACTOR` × `WP_DURATION_BASE`) switches the channels off again. The astro conditions
are not simulated; `fireWeekProgramEntry` runs any entry on demand, `runWeekPrograms` the entries
due at a given time. The power-up behaviour (`POWERUP_*`) is not simulated.

hmipserver keeps the name and description of `addLink` and `setLinkInfo` (measured on 2.2.0; an
older study saw them dropped), as the simulator does. The same measurement saw hmipserver store an
enum value outside the `VALUE_LIST` in MASTER (`LOGIC_COMBINATION` 99 or `'LOGIC_FOO'`), read it
back and raise no fault; the simulator's `configPendingMode` `'hmip'` (measured on 3.89.8) faults and
raises a sticky `CONFIG_PENDING`, and `'strict'` refuses the write.

### CONFIG_PENDING

What a `putParamset MASTER` does, per interface (`interfaces.<iface>.configPendingMode`):

| `configPendingMode` | what a `putParamset MASTER` does                                                                                                                                                         |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'hmip'`            | measured hmipserver: stores everything, faults when the result is not transferable, poisons the channel on an unknown parameter, sticky `CONFIG_PENDING` on a wrong type, no range check |
| `'bidcos'`          | measured rfd: no fault, unknown parameters dropped, values clamped or ignored, `CONFIG_PENDING` while the change is queued                                                               |
| `'strict'`          | a model: an invalid write is answered with a fault and nothing is written                                                                                                                |
| `'pending'`         | a model: the write is accepted, the valid parameters are stored, the rejected ones are recorded, and a sticky `CONFIG_PENDING` is raised                                                 |

- **hmipserver stores what it rejects.** Everything in the struct is written into its own
  configuration for the channel first; the fault comes afterwards, when the result cannot be
  transferred to the device. A parameter the channel does not have is stored **for ever** - it
  survives a restart, no RPC method removes it, and from then on every `putParamset` on that
  channel faults, including one with an empty struct (`sim.getPoisonedChannels(iface)`; deleting
  the device is the only cure, on the hardware too). A value of the wrong type raises a sticky
  `CONFIG_PENDING`, which a valid full MASTER write clears. A number outside `MIN`..`MAX` is
  accepted without a word.
- **rfd never faults on a value.** It drops a parameter the device does not have, ignores what it
  cannot use, clamps numbers into `MIN`..`MAX` and coerces strings - and answers `ok` to all of
  it. `CONFIG_PENDING` there means "a configuration is queued for the device" and clears when the
  device takes it (`configPendingDelay`), which on a battery device is when it next wakes up.
- In `'strict'` and `'pending'` a sticky `CONFIG_PENDING` clears on a valid full MASTER write, on
  `clearConfigCache(deviceAddress)` or on `restoreConfigToDevice(deviceAddress)`. In `'hmip'` only
  the valid full MASTER write does: `clearConfigCache`, `restoreConfigToDevice` and
  `determineParameter` answer `-1 Generic error` there, exactly as hmipserver does.

The two models are the explanations that competed before the measurement (Homematic Manager issue
#98); they stay for applications that want to test against them.

### Paramset ids

`getParamsetId(address, paramset)` is the CCU's own name of a paramset; its WebUI picks the form of a
channel or a link side by it (`easymodes/<id>.tcl`). Measured 2026-10-30 on firmware 3.89.11:

- **hmipserver builds it** from the device type, the channel index and the key, lower case and
  joined by `_`: `hmipw-drbl4_2_link`, `hmipw-dri16_1_master`, `hmipw-dri16_master` for a device
  address. It does that for any key - `VALUES`, `SERVICE`, a peer address
  (`hmipw-dri16_1_00000000000102:1`), a name the channel does not have, `null` without one - and
  for a channel without a LINK paramset as well. The simulator does the same on `hmip`, `virtual`
  and `cuxd` (VirtualDevices and CUxD not measured).
- **rfd and hs485d answer the `id` of the `<paramset>` in the device file** (`firmware/rftypes`,
  `firmware/hs485types`): `cc_tc_dev_master` for a device address (MASTER only), `maint_ch_master`,
  `cc_tc_ch_wsr_link`, `hmw_input_ch_values` for a channel. Another key on a channel is taken as a
  peer address and answers the LINK id; a paramset the address does not have - LINK or VALUES of a
  device, LINK of a maintenance channel, any other key there - is `-3 Unknown paramset`. The
  simulator answers from `data/paramset-ids.json` (261 device types, by type and the device file's
  version, which is the description's `VERSION`; built by `tools/paramset-ids.js` from
  OpenCCU-Base), the `unknownParamsetDescription` entry of the fault table for a paramset the
  address does not list, and `''` for a type the files do not describe.
- An unknown address is `unknownInstance` on all of them. `paramsetIds` in the constructor options
  answers before the rules above.

### Fault codes

The default table is **hmipserver's**, because that is the one an application has to survive
(measured):

| key                          | code | string                          | when                                                                                                                    |
| ---------------------------- | ---- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `unknownMethod`              | -1   | Invalid XML-RPC message         | no handler for the method name (hmipserver answers this without a faultCode)                                            |
| `unknownInstance`            | -2   | Invalid device                  | address not known to this interface                                                                                     |
| `unknownParamset`            | -2   | Invalid device                  | `getParamset`/`putParamset` of a paramset the device does not have                                                      |
| `unknownParamsetDescription` | -3   | Unknown Paramset                | `getParamsetDescription` of a paramset the channel does not list (3.89.11 appends the name: `Unknown Paramset: NOSUCH`) |
| `unknownLink`                | -2   | Invalid device                  | the two channels are not linked                                                                                         |
| `unknownParameter`           | -5   | Unknown Parameter for value key | the paramset has no such parameter                                                                                      |
| `readOnly`                   | -5   | Invalid parameter or value      | `OPERATIONS & 2` is not set                                                                                             |
| `typeError`                  | -5   | Invalid parameter or value      | value does not fit the parameter's `TYPE`                                                                               |
| `outOfRange`                 | -5   | Invalid parameter or value      | ENUM value not in `VALUE_LIST`; a number outside `MIN`..`MAX` unless it is one of the parameter's `SPECIAL` values      |
| `invalidValue`               | -5   | Invalid parameter or value      | the stored channel configuration cannot be transferred                                                                  |
| `notSupported`               | -1   | Generic error                   | a method this interface does not implement                                                                              |
| `notReachable`               | -1   | Generic error (UNREACH)         | a sleeping battery device                                                                                               |
| `invalidArguments`           | -321 | Invalid arguments               | wrong number of arguments; hmipserver really answers a Java exception message here                                      |

A parameter's `SPECIAL` value is valid wherever it lies: a BidCos time's `NOT_USED` (111600 with
`MAX` 108000) is how every WebUI link write stores "not used", and rfd 3.89.x takes it, reads it back
unchanged and raises no `CONFIG_PENDING` (measured on an HM-LC-Sw1-Pl-2's link). The simulator takes
it in `putParamset` and `setValue`, and rfd's MASTER mode does not clamp it (until 1.6.0 it was
`outOfRange`).

Over XML-RPC a fault is an XML-RPC fault, over BIN-RPC a message of type `0xff` with a
`faultCode`/`faultString` struct. rfd's table is exported as `BIDCOS_FAULTS` and differs in more
than wording - it answers **no fault at all** for an unknown paramset name (it takes the name as a
peer address), for a missing argument, and for a `setValue` on a read-only datapoint:

```js
const {FAULT_TABLES} = require('hm-simulator/lib/faults.js');
new HmSim({faults: FAULT_TABLES.bidcos});
new HmSim({faults: {unknownParameter: {faultCode: -4, faultString: 'Unknown parameter'}}}); // one entry
```

### On the wire

The XML-RPC answers carry the bytes the interface processes send (measured on openccu-lite 2.3.0,
firmware 3.89.14, and on 3.89.11), per interface (`interfaces.<iface>.xmlrpcStyle`):

- **hmipserver and VirtualDevices** (`'hmipserver'`): `<?xml version='1.0' encoding='ISO-8859-1'?>`
  and the answer on one line, with no header but `content-length` (no `Content-Type`). A method
  they do not have is answered with an **empty 200** (`unknownMethodAnswer: 'empty'`), which
  homematic-xmlrpc's client rejects as `Invalid XML-RPC message` without a `faultCode`.
- **rfd and hs485d** (`'xmlrpcpp'`, their XmlRpc++ 0.13): `<?xml version="1.0"
encoding="iso-8859-1"?>`, a newline, the value on a line of its own after a tab, headers
  `Server: XMLRPC++ 0.13` and `Content-Type: text/xml; charset=iso-8859-1`. A method they do not
  have is `-1 <method>: unknown method name`, over BIN-RPC as well (unless `faults` sets
  `unknownMethod`).

Both send text in **ISO-8859-1** (a character beyond it as a character reference) and integers as
`<i4>`, strings as a bare `<value>` (see [Connecting a client](#connecting-a-client)). A client that reads the answer as
UTF-8 whatever the prolog says - homematic-xmlrpc's client does unless given `responseEncoding:
'latin1'` - turns `Küche` into mojibake, on a CCU as here. CUxD stays `'plain'`, homematic-xmlrpc's
own answer (UTF-8, `<int>`, nothing declared), which every interface gives with `xmlrpcStyle:
'plain'` and `unknownMethodAnswer: 'fault'` - the simulator's answers until 1.6.0.

`getVersion` answers what the process does: rfd its version, hmipserver the firmware (`3.89.14` on
openccu-lite 2.3.0, `3.89.11.20260919` on another system), VirtualDevices `UNDEFINED`; hs485d has
none. The defaults are one measured system's; `interfaces.<iface>.version` sets another.

### Unknown addresses and paramsets

Measured 2026-10-02 on rfd and hmipserver of firmware 3.89.11, with a device address and a channel
address alike: an address the interface does not know is a fault from every method that takes one -
`getDeviceDescription`, `getParamsetDescription`, `getParamset`, `getLinks`, `getLinkPeers` - rfd's
`-2 Unknown instance`, hmipserver's `-2 Invalid device`. The simulator answers `unknownInstance` of
the table in force everywhere (until 1.3.1 `getParamsetDescription` answered `''` there).

VirtualDevices is the exception for `getDeviceDescription`: an address it does not know - a device,
a channel, or a channel number a group does not have - answers an **empty description**, every
field present and empty (`ADDRESS` `""`, `TYPE` `""`, `VERSION` 0, `FLAGS` 0, `CHILDREN`,
`PARAMSETS` and `TEAM_CHANNELS` empty strings), not a fault; measured for `HmIP-HEATING` groups on
openccu-lite 2.3.0 and for `HM-CC-VG-1` groups on a CCU3 3.89.14. The simulator answers the same
(until 1.5.1 the fault). A client tells it apart from a real description by its empty `ADDRESS`.
A channel's own `CHILDREN` VirtualDevices sends as an empty value (the empty string), not an empty
array, in `listDevices`, `getDeviceDescription` and `newDevices`; a group's `CHILDREN` is an array
(measured on openccu-lite 2.3.0; hmipserver and rfd send arrays). The simulator does the same on
the wire, whatever the description it was given holds (until 1.6.0 an array).
`getParamsetDescription` and `getParamset` of an unknown address answer an **empty struct** `{}` on
VirtualDevices, and so does `getParamsetDescription` of a paramset a known channel does not list
(e.g. `MASTER` on a 2.0.0 heating group's channel 6); measured on openccu-lite 2.3.0. The simulator
answers the same (until 1.6.0 the faults).

`getParamsetDescription` of a paramset the channel does not have: hmipserver answers `-3 Unknown
Paramset: <name>`; rfd answers `-3 Unknown paramset` on a channel without a `LINK` paramset and the
`LINK` description on a channel that has one (the name is taken as a peer address, as `getParamset`
does). The simulator answers `unknownParamsetDescription` whenever the channel's `PARAMSETS` lacks
the name. A paramset the channel lists but the description set has no entry for still answers `''`:
that is a gap in the fixture (logged once, see
[Device data and fixtures](#device-data-and-fixtures)), not something an interface process does.

### Service messages

`getServiceMessages` answers `[[address, datapoint, value]]`: every datapoint whose description
flags it as a service message and whose value is set, plus what `setServiceMessage` and the
`serviceMessages` option add. rfd answers an empty **string** rather than an empty array when
nothing is pending (measured); `serviceMessagesEmptyAsString: true` does the same - off by default,
because it breaks every client that assumes an array, which is why a client should be tested with it
once. Teams (`listTeams`) have the shape rfd was read to have on a CCU3.

**Suppression** (hmipserver only, eQ-3's HmIP addendum): `suppressServiceMessages(channelAddress,
parameter, suppress)` takes one of the channel's service parameters or `''` for all of them, and
ignores a parameter without the service flag; `getSuppressedServiceMessages(channelAddress)`
answers the suppressed ones (`[]` for an address it does not know). Measured on 3.89.11. A
suppressed message is left out of `getServiceMessages` and its datapoint reports the value that
raises no message (`false`), in `getValue`, `getParamset` and events, while the stored value stays;
a new occurrence stays suppressed until the suppression is lifted. That a change of the suppression
sends that value as an event is the simulator's model.

VirtualDevices, CUxD and hmipserver were seen to answer `getServiceMessages` with the fault
`Invalid XML-RPC message` on 3.89.x (hmipserver answered it on 3.89.11);
`interfaces.<iface>.getServiceMessagesFault: true` does the same, for a client that has to survive
it.

### A callback server that hangs

`interfaces.<iface>.listenerModel: 'measured'`. Measured on firmware 3.89.8 (2026-09-25) with a
callback server that accepts the connection and never answers:

| interface      | what happens                                                                                                                                                                                                                                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hmip`         | `init` is answered at once, `listDevices` is called back afterwards. While that callback hangs, **no event reaches any client** of the interface; they are queued and follow when the connection ends, and the client that hung is not called again. A client that hangs _after_ its registration holds up only itself.                     |
| `rfd`, `wired` | `system.listMethods` is called back **before** `init` answers, and until it returns **the interface answers nothing at all**, to anybody. When the connection ends, it is tried three more times at once and the client is registered anyway. A registered client that does not take a callback within `deliveryTimeout` (10 s) is dropped. |

That `listDevices` also comes before rfd answers the `init` is the simulator's model, not a
measurement; so is everything with the default `'isolated'`, where every client is on its own.

### The calls of openccu-lite's daemon

`logLevel` (rfd and hs485d answer the level, 5 until one is set; hmipserver an empty string),
`changeKey` (rfd, hmipserver; recorded in `sim.keyChanges`) and `refreshDeployedDeviceFirmwareList`
(rfd, hmipserver; recorded in `sim.firmwareListRefreshes`) answer as the interfaces were measured to
on firmware 3.89.x; the simulator does no cryptography and loads no firmware.

### The calls of Homematic Manager

Measured on rfd and hmipserver of firmware 3.89.11 (read-only calls, and one suppression set and
lifted again):

| call                                     | rfd                                                                    | hmipserver                                |
| ---------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------- |
| `getKeyMismatchDevice(reset)`            | `''` when no device holds another key                                  | the same                                  |
| `getMetadata(address, key)`, key not set | fault `-1 Failure`, for an unknown address too                         | an empty value                            |
| `getAllMetadata(address)`, nothing set   | fault `-1 Failure`                                                     | not in `system.listMethods`               |
| `listReplaceableDevices(address)`        | `[]` for its own `BidCoS-RF`, `-2 Unknown instance` for an unknown one | an empty HTTP body, always                |
| `getVersion()`                           | `2.6.0`                                                                | the firmware, `3.89.11.…`                 |
| `getLGWStatus()`                         | `unknown method name`, with and without a LAN gateway in the system    | not in `system.listMethods`               |
| `suppressServiceMessages(…)`             | not in `system.listMethods`                                            | see [Service messages](#service-messages) |

The simulator answers so, with the fault table in force (`-1 Generic error` under hmipserver's
default table where rfd says `-1 Failure`) and `''` for hmipserver's empty body. Its models:
`listReplaceableDevices` on rfd lists the other devices of the same `TYPE` that are unreachable
(`setReachable(iface, address, false)`; a device that still answers is not replaced); `setMetadata` on rfd
knows only its own addresses; `setInterfaceClock` is recorded, not measured (it sets the clock the
devices get). `addDevice(serial)` pairs only the device of `scriptKeyMismatch`, with the right
temporary key; any other serial is `unknownInstance`, the mismatch a `notSupported` fault.

`setInstallModeWithWhitelist(on, time, [{ADDRESS, KEY_MODE, KEY}])` (hmipserver only; the others
answer the unknown-method fault) opens the install mode for the listed SGTINs, as Homematic Manager
sends it for a device paired with the key from its sticker (`KEY_MODE: 'LOCAL'`, `KEY` the 32 hex
digits of the QR code), and `on: false` closes it; a list that is not an array of structs with an
`ADDRESS` is `invalidArguments`. Which devices it admits is the simulator's model, not a
measurement: a device of `scriptInclusion` joins when it is on the list and the entry's `LOCAL` key
is its own (or the entry names another key mode, the key server's), is **declined** when the `LOCAL`
key is another - nothing joins, no RPC client is told, `getInclusions` records it, the device stays
in reach - and is not admitted (`ignored`) when it is not on the list. Opened with `setInstallMode`,
the device joins.

`scriptInclusion`'s `refuse` scripts the other ways an HmIP pairing fails, each recorded with the
result a client that reads hmipserver's log would see: `'key-server'` (`rejected` - the key server
refuses the device, as it does for one still paired with another central unit), `'unreachable'`
(`aborted` - the key server was not reached) and `'unsupported'` (`unsupported` - the system does
not know the device type). The first two need the key server asked: a whitelist entry with the
device's own `LOCAL` key pairs it anyway. Nothing joins, no RPC client is told, and the device stays
in reach for the next install mode. The reasons are the ones hmipserver writes into its log; that
the simulator records them in `getInclusions` instead is its model.

`deleteDevice(address, flags)` with `DELETE_FLAG_DEFER` (4) does not remove an unreachable device
(`setReachable(iface, address, false)`) at once: the delete waits until the device is reachable
again (`setReachable(…, true)`), then it goes with `deleteDevices` as any other. `abortDeleteDevice(address)`
cancels a waiting delete (an empty answer, also when nothing waits; a channel is `notSupported`, an
unknown address `unknownInstance`); `getPendingDeletes(iface)` lists them. A reachable device goes at
once whatever the flags, and so does an unreachable one without the flag. This is the simulator's
model of the RPC specification's words, not a measurement.

`searchDevices()` (BidCos-Wired only; the others answer the unknown-method fault) searches the bus:
the devices of `scriptNewDevices('wired', …)` join at once with `newDevices`, and the answer is how
many devices joined (0 without a script). The simulator's model.

## ReGa mock

`rega: {port: 8181, ...}` starts an HTTP server that answers `POST /<name>.exe` as the CCU's
`rega.exe` does - the script output followed by an `<xml>` block - for the scripts of the
[homematic-rega](https://github.com/hobbyquaker/homematic-rega) client, recognised by their first
line. Each answers the option of the same name:

| first line          | client call      | option      | one element                                                                       |
| ------------------- | ---------------- | ----------- | --------------------------------------------------------------------------------- |
| `!# devices.rega`   | `getChannels()`  | `channels`  | `{id: 1001, address: 'LAB0000002:1', name: 'Plug'}`                               |
| `!# variables.rega` | `getVariables()` | `variables` | `{id: 950, name: 'Presence', val: true, ts: '2026-01-01 12:00:00'}`               |
| `!# programs.rega`  | `getPrograms()`  | `programs`  | `{id: 2000, name: 'Lights off', active: true}`                                    |
| `!# rooms.rega`     | `getRooms()`     | `rooms`     | `{id: 20, name: 'Hall', channels: [1001]}`                                        |
| `!# functions.rega` | `getFunctions()` | `functions` | `{id: 30, name: 'Light', channels: [1001]}`                                       |
| `!# values.rega`    | `getValues()`    | `values`    | `{name: 'BidCos-RF.LAB0000002:1.STATE', value: false, ts: '2026-01-01 12:00:00'}` |

Of the other scripts, these are applied to the mock's state: `dom.GetObject(id).State(value)` (a
variable), `.Name("...")` (any object; also recorded in `sim.regaSim.renames` as `{id, name,
script}`), `.Active(true|false)` and `.ProgramExecute()` (a program). Every script, applied or not,
is recorded in `sim.regaSim.scripts` and anything else is answered with an empty output. `rega`
also takes `listenAddress`, `tls` and `auth` (inherited from the simulator's when not given);
`sim.regaSim.port` is the port once `whenReady()` resolved.

## TLS and basic auth

`tls: true` serves every XML-RPC server - hmipserver, VirtualDevices, the XML-RPC half of rfd's and
BidCos-Wired's ports - and the ReGa mock over HTTPS; BIN-RPC has no TLS and stays plain, as on a
CCU. The certificate is self-signed, for `localhost`/`127.0.0.1`, generated per run and available
as `sim.tls.cert` (PEM; `--tls-cert-out <file>` on the command line), so a client either trusts
that or connects with `rejectUnauthorized: false`. `tls: {key, cert}` uses your own pair instead.

`auth: {username, password}` requires HTTP basic auth on the same servers (the XML-RPC ones and
ReGa); BIN-RPC has none. Callbacks to `https://` urls are made with `rejectUnauthorized: false`.

## Behaviour scripts

A behaviour script is a module in `behaviorPath` that exports `api => {...}` and makes devices act
on their own with `api.emit('setValue', iface, address, datapoint, value)` - a device report, so it
may set datapoints a client could not write (`PRESS_SHORT`, `UNREACH`). **They are on by default:**
without `behaviorPath` the two examples in the package's `behaviors/` load and press `BidCoS-RF:1`
every 5 s and toggle `0000D3C98C9233:1` every 60 s - events a test did not ask for, and timers that
keep the process alive. Pass `behaviorPath: false` (or `--no-behaviors`) in tests.

## Command line

```
Usage: hm-simulator [options]

  --listen-address <ip>     default 127.0.0.1
  --binrpc-port <port>      rfd (BIN-RPC and XML-RPC), default 2001
  --xmlrpc-port <port>      hmipserver, default 2010
  --wired-port <port>       BidCos-Wired, off unless given or configured
  --virtual-port <port>     VirtualDevices, off unless given
  --cuxd-port <port>        CUxD, off unless given
  --rega-port <port>        ReGa mock, default 8181
  --no-rega                 do not start the ReGa mock
                            every port may be 0: the system picks a free one
  --ports-json <file|->     once every server listens, write the ports as JSON to the file, or
                            as one line to stdout with "-" (the log then goes to stderr)
  --config <file>           constructor options as a .json or .js file; the flags override it
  --devices <file>          a device file: {devices: {rfd, hmip, ...}, paramsetDescriptions, links,
                            bidcosInterfaces, paramsets}, such as data/fixtures/lab-2026-09.json;
                            default: the bundled rfd and hmip lists
  --tls                     serve the XML-RPC servers over TLS with a generated certificate
  --tls-cert-out <file>     write that certificate (PEM) to the file
  --auth <user:password>    HTTP basic auth for the XML-RPC servers and ReGa
  --behavior-path <dir>     behaviour scripts, default the bundled examples
  --no-behaviors            no behaviour scripts
  --control-port <port>     the scenario API over HTTP on 127.0.0.1, off unless given
  --device-logic            the devices act on their own: links, virtual channels, week programs
  -v, --verbosity <level>   error|warn|info|debug, default info
  --version
  -h, --help
```

Unlike the library, the CLI listens on `127.0.0.1`, starts the ReGa mock on 8181 and loads the
bundled device lists unless `--devices` or `--config` says otherwise.

**Out of process** - start it with every port `0` and `--ports-json -`, wait for the first line on
stdout, and read the ports from it:

```
$ hm-simulator --binrpc-port 0 --xmlrpc-port 0 --no-rega --no-behaviors \
    --devices node_modules/hm-simulator/data/fixtures/lab-2026-09.json --wired-port 0 \
    --control-port 0 --ports-json -
{"rfd":40123,"wired":40124,"hmip":40125,"control":40126}
```

`--ports-json <file>` writes the same object to a file instead (atomically: a reader never sees
half of it). A port that is taken ends the process with exit code 1 and the address in the
message. `SIGTERM` and `SIGINT` close every server and exit 0.

`--config` takes the constructor options as a file; `devices` and `paramsetDescriptions` in it may
be paths (relative to the file), `devices` a device file as for `--devices`. Everything without a
flag of its own - `interfaces`, `faults`, `serviceMessages`, `newDevices`, `rega`'s data - goes
there. The flags win over the file:

```json
{
  "devices": "node_modules/hm-simulator/data/fixtures/lab-2026-09.json",
  "interfaces": {"rfd": {"serviceMessagesEmptyAsString": true}},
  "rega": {"variables": [{"id": 950, "name": "Presence", "val": true}]}
}
```

### The control port

`--control-port` (loopback only) is the [scenario API](#scenario-api) over HTTP:
`POST /scenario/<call>` with a JSON array of the arguments, `GET /scenario/<call>` for one without
arguments. The answer is `{"result": ...}`; a fault is `400` with `faultCode` and `faultString`, an
unknown call `404`. `GET /ports` answers the ports. The calls: `addDevice`, `removeDevice`,
`fireEvent`, `fireEvents`, `sendCondition`, `getOutputs`, `fireWeekProgramEntry`, `runWeekPrograms`, `setValue` (the device reporting a value, as a behaviour script does),
`setServiceMessage`, `scriptNewDevices`, `scriptKeyMismatch`, `scriptInclusion`, `removeInclusion`, `getInclusions`,
`getInstallWhitelist`, `getInstallModeLog`, `getPendingDeletes`, `dropConnection`, `stopInterface`, `startInterface`,
`restartInterface`, `injectFault`, `clearFaults`, `setReachable`, `setLowBattery`, `setDutyCycle`,
`setCarrierSense`, `offerFirmware`, `schedule`, `getDevice`, `getWriteLog`, `getConfigPending`, `setConfigPending`, `clearConfigPending`,
`getPoisonedChannels`, `getMissingParamsetDescriptions`, `getCallbackLog`, `getTempKey`,
`getInstallMode`.

```
curl -s -X POST localhost:40126/scenario/setReachable -d '["rfd", "LAB0000002", false]'
```

## Upgrading from 0.x

- `require('hm-simulator/sim')` and `require('hm-simulator/sim.js')` keep returning the `HmSim`
  class; `sim.mjs` is the ESM entry point.
- The constructor options `config.listenAddress`, `config.binrpcListenPort`,
  `config.xmlrpcListenPort`, `devices`, `log`, `behaviorPath` and `rega` are unchanged, and so are
  `sim.api`, `sim.regaSim`, `sim.values`, `sim.rfdServer`, `sim.hmipServer` and `sim.close()`.
- Everything new is off by default: no additional server starts, no TLS, no basic auth.
- `configPendingMode` **is** on by default, though: since the lab measurement of 2026-09-05 the
  `hmip` interface defaults to `'hmip'` and `rfd`/`wired` to `'bidcos'`, so an application is
  tested against what the interface processes really do rather than against a guess. Pass
  `interfaces: {rfd: {configPendingMode: 'strict'}}` for the old behaviour.
- The fault codes changed with the same measurement (`-3` -> `-2`, `-4`/`-6`/`-7` -> `-5`, and the
  strings with them). A test that asserts a code has to be updated; `FAULT_TABLES` and the
  `faults` option restore any other table.
- Calls that used to be answered with an empty string because they had no handler now do something:
  `getParamset`, `putParamset`, `getLinks`, `getServiceMessages`, `listBidcosInterfaces`, `rssiInfo`
  and the rest of the table above. An unknown method now answers a fault instead of an empty string.
- Node >= 20.19. `binrpc` 4 and `homematic-xmlrpc` 2 are the only runtime dependencies.

## Contributing

Pull requests welcome. `npm run lint` and `npm test` have to pass; a new RPC method or scenario call
comes with a test over both transports where it applies.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## License

MIT
Copyright (c) 2017 Sebastian Raff

[mit-badge]: https://img.shields.io/badge/License-MIT-blue.svg?style=flat
[mit-url]: LICENSE
