'use strict';

// RX_MODE of the shipped device lists against what real interface processes answered: the lab dump
// (data/fixtures/lab-2026-09.json) wherever it has the type, the measured table tools/rx-modes.json elsewhere.
// Consumers derive the config-pending guidance (press the button, wait, next wake-up) from these bits.

const {test} = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const DATA = path.join(__dirname, '..', 'data');
const lab = require(path.join(DATA, 'fixtures', 'lab-2026-09.json'));
const {types: measured} = require('../tools/rx-modes.json');

/** The root devices of a device file: `{devices: [...]}` or `{devices: {<iface>: {devices: [...]}}}`. */
function rootDevices(file) {
    const {devices} = require(path.join(DATA, file));
    const list = Array.isArray(devices) ? devices : Object.values(devices).flatMap((iface) => iface.devices);
    return list.filter((device) => !device.PARENT);
}

/** type (lower case) -> the set of RX_MODE values the lab systems answered */
const labModes = new Map();
for (const device of rootDevices('fixtures/lab-2026-09.json')) {
    const key = device.TYPE.toLowerCase();
    if (!labModes.has(key)) {
        labModes.set(key, new Set());
    }
    labModes.get(key).add(device.RX_MODE);
}

const measuredModes = new Map(Object.entries(measured).map(([type, entry]) => [type.toLowerCase(), entry]));

const SHIPPED = [
    'devices-hmip.json',
    'devices-rfd.json',
    'fixtures/devices.json',
    'fixtures/hmip-wired.json',
    'fixtures/lab-devices.json',
];

test('the lab dump has the types this test leans on', () => {
    assert.ok(lab.devices.hmip && lab.devices.rfd);
    for (const type of ['hmip-pdt', 'hmip-wrc2', 'hmipw-drs8', 'hm-cc-tc', 'hm-sec-sc']) {
        assert.ok(labModes.has(type), type);
    }
});

test('the measured table agrees with the lab dump', () => {
    for (const [type, entry] of measuredModes) {
        const real = labModes.get(type);
        if (real) {
            assert.deepStrictEqual([...real], [entry.rxMode], `${type}: lab answered ${[...real]}`);
        } else {
            assert.doesNotMatch(entry.source, /^lab$/, `${type} claims the lab dump, which does not have it`);
        }
        assert.ok(Number.isInteger(entry.rxMode) && entry.rxMode >= 0 && entry.rxMode < 32, type);
    }
});

for (const file of SHIPPED) {
    test(`${file}: RX_MODE as real devices answer it`, () => {
        const devices = rootDevices(file);
        assert.ok(devices.length > 0);
        for (const device of devices) {
            const type = device.TYPE.toLowerCase();
            const where = `${file} ${device.TYPE} ${device.ADDRESS}`;
            if (device.RX_MODE === undefined) {
                // the wired RS485 module answers no RX_MODE, in the lab dump as well
                assert.ok(labModes.get(type)?.has(undefined), `${where} has no RX_MODE`);
                continue;
            }
            if (labModes.has(type)) {
                assert.ok(
                    labModes.get(type).has(device.RX_MODE),
                    `${where}: ${device.RX_MODE}, lab ${[...labModes.get(type)]}`,
                );
            } else {
                assert.ok(measuredModes.has(type), `${where}: no measured RX_MODE - add one to tools/rx-modes.json`);
                assert.strictEqual(device.RX_MODE, measuredModes.get(type).rxMode, where);
            }
        }
    });
}

test('the config-pending device kinds are all in the fixtures', () => {
    const all = SHIPPED.flatMap(rootDevices);
    const byType = (type) => all.find((device) => device.TYPE === type);
    // BidCos wake-on-radio (BURST), BidCos always on, an HmIP battery device, an HmIP mains actuator
    assert.strictEqual(byType('HM-CC-RT-DN').RX_MODE & 2, 2);
    assert.strictEqual(byType('HM-LC-Sw1-Pl').RX_MODE, 1);
    assert.strictEqual(byType('HMIP-WRC2').RX_MODE, 4);
    assert.strictEqual(byType('HmIP-PDT').RX_MODE, 0);
});
