'use strict';

const {describe, it, before, after} = require('node:test');
const assert = require('node:assert/strict');

const {startSim, binrpcCall, xmlrpcCall, waitFor, fixtures} = require('./helpers.js');

const SWITCH = fixtures.SWITCH_ADDRESS;

/** The fixture's switch under another serial, as a pairing brings it. */
function switchDescriptions(serial) {
    return fixtures
        .devices()
        .rfd.devices.filter((device) => device.ADDRESS === SWITCH || device.PARENT === SWITCH)
        .map((device) => {
            const copy = structuredClone(device);
            copy.ADDRESS = copy.ADDRESS.replace(SWITCH, serial);
            if (copy.PARENT) {
                copy.PARENT = serial;
            }
            if (copy.CHILDREN) {
                copy.CHILDREN = copy.CHILDREN.map((child) => child.replace(SWITCH, serial));
            }
            return copy;
        });
}

describe('the install mode, the temporary key and the firmware (task 28)', () => {
    let sim;
    let ports;
    let rfd;
    let hmip;

    before(async () => {
        ({sim, ports} = await startSim({
            interfaces: {rfd: {firmwareUpdateDelay: 10}, hmip: {firmwareUpdateDelay: 10}},
            paramsets: {
                rfd: {
                    'MODE0000001:1': {MASTER: {ON_TIME: 77}},
                    'MODE0000002:1': {MASTER: {ON_TIME: 77}},
                },
            },
        }));
        rfd = binrpcCall(ports.rfd);
        hmip = xmlrpcCall(ports.hmip);
    });
    after(() => {
        rfd.close();
        sim.close();
    });

    it('takes the temporary key away when the install mode is switched off', async () => {
        await rfd('setTempKey', ['geheim']);
        await rfd('setInstallMode', [true, 60, 1]);
        assert.equal(sim.getTempKey('rfd'), 'geheim');
        await rfd('setInstallMode', [false]);
        assert.equal(sim.getTempKey('rfd'), '');
    });

    it('takes it away when the install mode runs out', async () => {
        await rfd('setTempKey', ['geheim']);
        await rfd('setInstallMode', [true, 1, 1]);
        assert.equal(sim.getTempKey('rfd'), 'geheim');
        await waitFor(() => sim.getInstallMode('rfd') === 0 && sim.getTempKey('rfd') === '', {
            what: 'the end of the install mode',
            timeout: 3000,
        });
    });

    it('takes it away when the interface restarts', async () => {
        await rfd('setTempKey', ['geheim']);
        await sim.restartInterface('rfd', {downMs: 10});
        assert.equal(sim.getTempKey('rfd'), '');
        rfd.close();
        rfd = binrpcCall(ports.rfd);
    });

    it('records every setInstallMode call', async () => {
        const before = sim.getInstallModeLog('rfd').length;
        await rfd('setInstallMode', [true, 30, 2]);
        await rfd('setInstallMode', [false]);
        const log = sim.getInstallModeLog('rfd').slice(before);
        assert.deepEqual(
            log.map(({on, time, mode}) => ({on, time, mode})),
            [
                {on: true, time: 30, mode: 2},
                {on: false, time: 60, mode: 1},
            ],
        );
        assert.ok(log.every((entry) => typeof entry.ts === 'number'));
        assert.deepEqual(sim.getInstallModeLog('wired'), []);
    });

    it('resets the MASTER paramsets of a device that joins in mode 2, not in mode 1', async () => {
        sim.scriptNewDevices('rfd', switchDescriptions('MODE0000001'));
        await rfd('setInstallMode', [true, 60, 1]);
        await waitFor(() => sim.getDevice('rfd', 'MODE0000001') !== false, {what: 'the mode 1 pairing'});
        assert.equal((await rfd('getParamset', ['MODE0000001:1', 'MASTER'])).ON_TIME, 77);
        await rfd('setInstallMode', [false]);

        sim.scriptNewDevices('rfd', switchDescriptions('MODE0000002'));
        await rfd('setInstallMode', [true, 60, 2]);
        await waitFor(() => sim.getDevice('rfd', 'MODE0000002') !== false, {what: 'the mode 2 pairing'});
        const master = await rfd('getParamset', ['MODE0000002:1', 'MASTER']);
        const defaults = fixtures.paramsetDescriptions['BidCos-RF/HM-LC-Sw1-Pl/1.9/1/SWITCH/MASTER'];
        assert.equal(master.ON_TIME, defaults.ON_TIME.DEFAULT);
        await rfd('setInstallMode', [false]);
        sim.removeDevice('rfd', 'MODE0000001');
        sim.removeDevice('rfd', 'MODE0000002');
    });

    it('takes a scripted inclusion out of reach again', async () => {
        sim.scriptInclusion('hmip', '3014F711A000000000000101', {devices: []});
        sim.scriptInclusion('hmip', '3014-F711-A000-0000-0000-0102', {devices: []});
        sim.scriptInclusion('hmip', '3014F711A000000000000103', {devices: []});
        assert.equal(sim.removeInclusion('hmip', '3014-F711-A000-0000-0000-0101'), 1);
        assert.equal(sim.removeInclusion('hmip', '3014F711A000000000000101'), 0);
        assert.equal(sim.removeInclusion('hmip'), 2);
        assert.equal(sim.removeInclusion('rfd'), 0);

        // nothing left to hear
        const before = sim.getInclusions('hmip').length;
        await hmip('setInstallMode', [true, 60]);
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(sim.getInclusions('hmip').length, before);
        await hmip('setInstallMode', [false]);
    });

    it('offers a BidCos device a firmware without FIRMWARE_UPDATE_STATE, and updates it', async () => {
        sim.offerFirmware('rfd', SWITCH, '2.0');
        let description = await rfd('getDeviceDescription', [SWITCH]);
        assert.equal(description.AVAILABLE_FIRMWARE, '2.0');
        assert.equal(description.UPDATABLE, 1);
        assert.equal(description.FIRMWARE_UPDATE_STATE, undefined);

        assert.equal(await rfd('updateFirmware', [[SWITCH]]), true);
        await waitFor(() => sim.getDevice('rfd', SWITCH).FIRMWARE === '2.0', {what: 'the new firmware'});
        description = await rfd('getDeviceDescription', [SWITCH]);
        assert.equal(description.FIRMWARE_UPDATE_STATE, undefined);
    });

    it('keeps FIRMWARE_UPDATE_STATE on HmIP', async () => {
        sim.offerFirmware('hmip', fixtures.HMIP_ADDRESS, '9.9.9');
        const description = await hmip('getDeviceDescription', [fixtures.HMIP_ADDRESS]);
        assert.equal(description.FIRMWARE_UPDATE_STATE, 'NEW_FIRMWARE_AVAILABLE');
        assert.ok(description.UPDATABLE);
    });
});
