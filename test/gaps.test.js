'use strict';

const {describe, it, before, after} = require('node:test');
const assert = require('node:assert/strict');

const binrpc = require('binrpc');

const lab = require('../data/fixtures/lab-2026-09.json');
const {startSim, binrpcCall, xmlrpcCall, waitFor} = require('./helpers.js');
const {createControlServer} = require('../lib/control.js');

const copy = (value) => JSON.parse(JSON.stringify(value));
const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];

/** A heating group as VirtualDevices lists it, in the layout of the descriptions the fixture carries. */
function heatingGroup(address) {
    const types = [
        ['MAINTENANCE', ['MASTER', 'VALUES']],
        ['HEATING_CLIMATECONTROL_TRANSCEIVER', ['MASTER', 'VALUES']],
        ['HEATING_CLIMATECONTROL_SWITCH_TRANSMITTER', ['MASTER']],
        ['ROTARY_HANDLE_TRANSCEIVER', ['MASTER', 'VALUES']],
        ['SWITCH_TRANSMITTER', ['MASTER', 'VALUES']],
        ['KEY_TRANSCEIVER', ['MASTER']],
    ];
    const common = {FIRMWARE: '1.0.0', VERSION: 65536, FLAGS: 1};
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

    it('describes a heating group on VirtualDevices', async () => {
        sim.addDevice('virtual', ...heatingGroup('INT0000001'));
        const call = xmlrpcCall(ports.virtual, {path: '/groups'});
        // the group's own MASTER is empty, as hmipserver describes it
        assert.deepEqual(await call('getParamsetDescription', ['INT0000001', 'MASTER']), {});
        for (const [address, paramset] of [
            ['INT0000001:0', 'VALUES'],
            ['INT0000001:1', 'MASTER'],
            ['INT0000001:1', 'VALUES'],
        ]) {
            const description = await call('getParamsetDescription', [address, paramset]);
            assert.equal(typeof description, 'object', `${address} ${paramset}`);
            assert.ok(Object.keys(description).length > 0, `${address} ${paramset}`);
        }
        const values = await call('getParamsetDescription', ['INT0000001:1', 'VALUES']);
        assert.ok(values.SET_POINT_TEMPERATURE);
        assert.deepEqual(
            sim.getMissingParamsetDescriptions().filter((entry) => entry.iface === 'virtual'),
            [],
        );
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
