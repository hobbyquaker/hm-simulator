'use strict';

const {describe, it, before, after} = require('node:test');
const assert = require('node:assert/strict');

const binrpc = require('binrpc');

const lab = require('../data/fixtures/lab-2026-09.json');
const {startSim, binrpcCall, xmlrpcCall, waitFor} = require('./helpers.js');
const {createControlServer} = require('../lib/control.js');

const copy = (value) => JSON.parse(JSON.stringify(value));
const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];

/**
 * A heating group as VirtualDevices lists it, in the layout of the descriptions the fixture carries:
 * firmware 2.0.0 (`VERSION` 131072) as a group made today is, with channel 6
 * `CLIMATECONTROL_FLOOR_TRANSCEIVER`; 1.0.0 (65536) as an older group, channels 0 to 5.
 */
function heatingGroup(address, firmware = '2.0.0') {
    const types = [
        ['MAINTENANCE', ['MASTER', 'VALUES']],
        ['HEATING_CLIMATECONTROL_TRANSCEIVER', ['MASTER', 'VALUES']],
        ['HEATING_CLIMATECONTROL_SWITCH_TRANSMITTER', ['MASTER']],
        ['ROTARY_HANDLE_TRANSCEIVER', ['MASTER', 'VALUES']],
        ['SWITCH_TRANSMITTER', ['MASTER', 'VALUES']],
        ['KEY_TRANSCEIVER', ['MASTER']],
    ];
    if (firmware === '2.0.0') {
        types.push(['CLIMATECONTROL_FLOOR_TRANSCEIVER', ['VALUES']]);
    }
    const common = {FIRMWARE: firmware, VERSION: firmware === '2.0.0' ? 131072 : 65536, FLAGS: 1};
    return [
        {
            ...common,
            ADDRESS: address,
            TYPE: 'HmIP-HEATING',
            PARAMSETS: ['MASTER'],
            CHILDREN: types.map((_, index) => `${address}:${index}`),
        },
        ...types.map(([type, paramsets], index) => ({
            ...common,
            ADDRESS: `${address}:${index}`,
            TYPE: type,
            INDEX: index,
            PARENT: address,
            PARENT_TYPE: 'HmIP-HEATING',
            PARAMSETS: paramsets,
        })),
    ];
}

describe('the lab fixture', () => {
    let sim;
    let ports;

    before(async () => {
        ({sim, ports} = await startSim({
            devices: copy(lab.devices),
            paramsetDescriptions: lab.paramsetDescriptions,
            paramsets: copy(lab.paramsets),
            config: {virtualListenPort: 0},
        }));
    });
    after(() => sim.close());

    it('holds an HM-CC-TC week profile whose end times rise to 24:00 on every day', async () => {
        const call = binrpcCall(ports.rfd);
        const master = await call('getParamset', ['LAB0000001:2', 'MASTER']);
        call.close();
        for (const day of DAYS) {
            const ends = Array.from({length: 24}, (_, slot) => master[`TIMEOUT_${day}_${slot + 1}`]);
            const last = ends.indexOf(1440);
            assert.ok(last > 0, `${day} ends at 24:00`);
            for (let slot = 1; slot <= last; slot++) {
                assert.ok(ends[slot] > ends[slot - 1], `${day}: end time ${slot + 1} after the previous`);
            }
            assert.ok(
                ends.every((end) => end >= 10 && end <= 1440),
                day,
            );
        }
    });

    for (const [firmware, address, channels] of [
        ['2.0.0', 'INT0000001', 7],
        ['1.0.0', 'INT0000002', 6],
    ]) {
        it(`describes a heating group of firmware ${firmware} on VirtualDevices`, async () => {
            sim.addDevice('virtual', ...heatingGroup(address, firmware));
            const call = xmlrpcCall(ports.virtual, {path: '/groups'});
            const device = await call('getDeviceDescription', [address]);
            assert.equal(device.CHILDREN.length, channels);
            // the group's own MASTER is empty, as hmipserver describes it
            assert.deepEqual(await call('getParamsetDescription', [address, 'MASTER']), {});
            for (const [channel, paramset] of [
                ['0', 'VALUES'],
                ['1', 'MASTER'],
                ['1', 'VALUES'],
            ]) {
                const description = await call('getParamsetDescription', [`${address}:${channel}`, paramset]);
                assert.equal(typeof description, 'object', `${address}:${channel} ${paramset}`);
                assert.ok(Object.keys(description).length > 0, `${address}:${channel} ${paramset}`);
            }
            const values = await call('getParamsetDescription', [`${address}:1`, 'VALUES']);
            assert.ok(values.SET_POINT_TEMPERATURE);
            assert.deepEqual(
                sim.getMissingParamsetDescriptions().filter((entry) => entry.iface === 'virtual'),
                [],
            );
        });
    }

    it('describes the floor heating channel of a 2.0.0 group, VALUES only', async () => {
        const call = xmlrpcCall(ports.virtual, {path: '/groups'});
        const channel = await call('getDeviceDescription', ['INT0000001:6']);
        assert.equal(channel.TYPE, 'CLIMATECONTROL_FLOOR_TRANSCEIVER');
        assert.deepEqual(channel.PARAMSETS, ['VALUES']);
        const values = await call('getParamsetDescription', ['INT0000001:6', 'VALUES']);
        assert.deepEqual(Object.keys(values).sort(), [
            'DEW_POINT_ALARM',
            'EMERGENCY_OPERATION',
            'EXTERNAL_CLOCK',
            'FROST_PROTECTION',
            'HUMIDITY_LIMITER',
            'ON_TIME',
            'PRE_HUMIDITY_LIMITER',
            'STATE',
        ]);
        // VirtualDevices answers a paramset the channel does not list with an empty struct (measured)
        assert.deepEqual(await call('getParamsetDescription', ['INT0000001:6', 'MASTER']), {});
    });
});

describe('VirtualDevices: an unknown address', () => {
    let sim;
    let ports;

    before(async () => {
        ({sim, ports} = await startSim({
            devices: copy(lab.devices),
            paramsetDescriptions: lab.paramsetDescriptions,
            config: {virtualListenPort: 0},
        }));
        sim.addDevice('virtual', ...heatingGroup('INT0000001'));
    });
    after(() => sim.close());

    // measured on openccu-lite 2.3.0 (HmIP-HEATING) and a CCU3 3.89.14 (HM-CC-VG-1)
    const EMPTY = {
        TYPE: '',
        SUBTYPE: '',
        ADDRESS: '',
        RF_ADDRESS: 0,
        CHILDREN: '',
        PARENT: '',
        PARENT_TYPE: '',
        INDEX: 0,
        AES_ACTIVE: 0,
        PARAMSETS: '',
        FIRMWARE: '',
        AVAILABLE_FIRMWARE: '',
        UPDATABLE: true,
        FIRMWARE_UPDATE_STATE: '',
        VERSION: 0,
        FLAGS: 0,
        LINK_SOURCE_ROLES: '',
        LINK_TARGET_ROLES: '',
        DIRECTION: 0,
        GROUP: '',
        TEAM: '',
        TEAM_TAG: '',
        TEAM_CHANNELS: '',
        INTERFACE: '',
        ROAMING: 0,
        RX_MODE: 0,
    };

    for (const address of ['INT9999999', 'INT9999999:3', 'INT0000001:7', 'NOSUCHADDRESS']) {
        it(`answers getDeviceDescription(${address}) with an empty description, not a fault`, async () => {
            const call = xmlrpcCall(ports.virtual, {path: '/groups'});
            assert.deepEqual(await call('getDeviceDescription', [address]), EMPTY);
        });
    }

    it('keeps the fault on the other interfaces', async () => {
        const hmip = xmlrpcCall(ports.hmip);
        await assert.rejects(hmip('getDeviceDescription', ['INT9999999']), (error) => error.faultCode === -2);
        const rfd = binrpcCall(ports.rfd);
        try {
            // binrpc hands a fault over as the answer
            assert.equal((await rfd('getDeviceDescription', ['INT9999999'])).faultCode, -2);
        } finally {
            rfd.close();
        }
    });

    it('answers a fresh object each time', async () => {
        const first = sim.getDeviceDescription('virtual', 'INT9999999');
        first.TYPE = 'changed';
        assert.equal(sim.getDeviceDescription('virtual', 'INT9999999').TYPE, '');
    });

    // measured on openccu-lite 2.3.0: an empty struct, not a fault
    for (const address of ['INT9999999', 'INT9999999:3', 'INT0000001:7']) {
        it(`answers getParamsetDescription and getParamset of ${address} with an empty struct`, async () => {
            const call = xmlrpcCall(ports.virtual, {path: '/groups'});
            assert.deepEqual(await call('getParamsetDescription', [address, 'MASTER']), {});
            assert.deepEqual(await call('getParamsetDescription', [address, 'VALUES']), {});
            assert.deepEqual(await call('getParamset', [address, 'VALUES']), {});
            assert.deepEqual(await call('getParamset', [address, 'MASTER']), {});
        });
    }

    it('answers getParamsetDescription of a paramset the channel does not list with an empty struct', async () => {
        const call = xmlrpcCall(ports.virtual, {path: '/groups'});
        assert.deepEqual(await call('getParamsetDescription', ['INT0000001:6', 'MASTER']), {});
        assert.ok(Object.keys(await call('getParamsetDescription', ['INT0000001:6', 'VALUES'])).length > 0);
    });

    it('keeps the paramset faults on hmipserver', async () => {
        const hmip = xmlrpcCall(ports.hmip);
        await assert.rejects(hmip('getParamsetDescription', ['INT9999999', 'MASTER']), (e) => e.faultCode === -2);
        await assert.rejects(hmip('getParamset', ['INT9999999', 'VALUES']), (e) => e.faultCode === -2);
    });
});

describe("VirtualDevices: a channel's CHILDREN", () => {
    let sim;
    let ports;

    before(async () => {
        ({sim, ports} = await startSim({
            devices: copy(lab.devices),
            paramsetDescriptions: lab.paramsetDescriptions,
            config: {virtualListenPort: 0},
        }));
        sim.addDevice('virtual', ...heatingGroup('INT0000001'));
    });
    after(() => sim.close());

    // measured on openccu-lite 2.3.0: a channel's CHILDREN is an empty value, the group's an array
    it("listDevices sends a channel's CHILDREN as an empty string, the group's as an array", async () => {
        const call = xmlrpcCall(ports.virtual, {path: '/groups'});
        const list = await call('listDevices', []);
        const group = list.find((device) => device.ADDRESS === 'INT0000001');
        assert.deepEqual(group.CHILDREN.length, 7);
        const channels = list.filter((device) => device.PARENT === 'INT0000001');
        assert.equal(channels.length, 7);
        for (const channel of channels) {
            assert.equal(channel.CHILDREN, '', channel.ADDRESS);
        }
    });

    it('getDeviceDescription of a channel sends CHILDREN as an empty string', async () => {
        const call = xmlrpcCall(ports.virtual, {path: '/groups'});
        assert.equal((await call('getDeviceDescription', ['INT0000001:3'])).CHILDREN, '');
        assert.ok(Array.isArray((await call('getDeviceDescription', ['INT0000001'])).CHILDREN));
    });

    it('newDevices to a client sends the channels the same way', () => {
        const sent = [];
        const original = sim.tellClientsParams;
        sim.tellClientsParams = (iface, method, params) => sent.push({iface, method, params});
        try {
            sim.addDevice('virtual', ...heatingGroup('INT0000002'));
        } finally {
            sim.tellClientsParams = original;
        }
        const added = sent.find((entry) => entry.method === 'newDevices').params[0];
        assert.ok(Array.isArray(added.find((device) => device.ADDRESS === 'INT0000002').CHILDREN));
        assert.ok(added.filter((device) => device.PARENT).every((device) => device.CHILDREN === ''));
    });

    it('leaves the stored description and the other interfaces alone', async () => {
        assert.equal(sim.getDeviceDescription('virtual', 'INT0000001:3').CHILDREN, undefined);
        const hmip = xmlrpcCall(ports.hmip);
        const channel = (await hmip('listDevices', [])).find((device) => device.PARENT);
        assert.ok(Array.isArray(channel.CHILDREN));
    });
});

describe('config pending from a test', () => {
    let sim;
    let ports;
    let control;

    before(async () => {
        ({sim, ports} = await startSim({devices: copy(lab.devices), paramsetDescriptions: lab.paramsetDescriptions}));
        control = await createControlServer(sim, {port: 0});
    });
    after(() => {
        control.close();
        sim.close();
    });

    async function scenario(method, args) {
        const response = await fetch(`http://127.0.0.1:${control.address().port}/scenario/${method}`, {
            method: 'POST',
            body: JSON.stringify(args),
        });
        return response.json();
    }

    it('setConfigPending with sticky stays although configPendingDelay is 0; clearConfigPending ends it', async () => {
        await scenario('setConfigPending', ['rfd', 'LAB0000002:1', {sticky: true}]);
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.deepEqual((await scenario('getConfigPending', ['rfd'])).result, [{address: 'LAB0000002', sticky: true}]);
        const call = binrpcCall(ports.rfd);
        assert.equal(await call('getValue', ['LAB0000002:0', 'CONFIG_PENDING']), true);
        await scenario('clearConfigPending', ['rfd', 'LAB0000002']);
        assert.equal(await call('getValue', ['LAB0000002:0', 'CONFIG_PENDING']), false);
        call.close();
        assert.deepEqual(sim.getConfigPending('rfd'), []);
    });
});

describe('replaceDevice', () => {
    it('tells the clients replaceDevice(id, old, new) before the deleteDevices of the old device', async () => {
        const device = (address) => [
            {
                ADDRESS: address,
                TYPE: 'HM-LC-Sw1-Pl-2',
                FIRMWARE: '1.9',
                VERSION: 1,
                PARAMSETS: ['MASTER'],
                CHILDREN: [`${address}:0`, `${address}:1`],
            },
            {
                ADDRESS: `${address}:0`,
                TYPE: 'MAINTENANCE',
                PARENT: address,
                PARENT_TYPE: 'HM-LC-Sw1-Pl-2',
                INDEX: 0,
                VERSION: 1,
                PARAMSETS: ['MASTER', 'VALUES'],
            },
            {
                ADDRESS: `${address}:1`,
                TYPE: 'SWITCH',
                PARENT: address,
                PARENT_TYPE: 'HM-LC-Sw1-Pl-2',
                INDEX: 1,
                VERSION: 1,
                PARAMSETS: ['LINK', 'MASTER', 'VALUES'],
            },
        ];
        const {sim, ports} = await startSim({
            devices: {rfd: {devices: [...device('OLD0000001'), ...device('NEW0000001')]}, hmip: {devices: []}},
            paramsetDescriptions: lab.paramsetDescriptions,
        });
        const calls = [];
        const server = await new Promise((resolve) => {
            const created = binrpc.createServer({host: '127.0.0.1', port: 0}, () => resolve(created));
        });
        for (const method of [
            'listDevices',
            'newDevices',
            'deleteDevices',
            'replaceDevice',
            'event',
            'system.multicall',
        ]) {
            server.on(method, (error, params, callback) => {
                calls.push({method, params});
                callback(null, method === 'listDevices' ? [] : '');
            });
        }
        server.on('NotFound', () => {});
        const call = binrpcCall(ports.rfd);
        await call('init', [`xmlrpc_bin://127.0.0.1:${server.server.address().port}`, 'replace']);
        assert.equal(await call('replaceDevice', ['OLD0000001', 'NEW0000001']), true);
        await waitFor(() => calls.some((entry) => entry.method === 'deleteDevices'), {what: 'deleteDevices'});
        const order = calls.filter((entry) => ['replaceDevice', 'deleteDevices'].includes(entry.method));
        assert.deepEqual(order[0], {method: 'replaceDevice', params: ['replace', 'OLD0000001', 'NEW0000001']});
        assert.equal(order[1].method, 'deleteDevices');
        call.close();
        server.close();
        sim.close();
    });
});
