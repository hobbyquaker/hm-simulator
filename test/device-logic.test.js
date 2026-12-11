'use strict';

const {describe, it, before, after} = require('node:test');
const assert = require('node:assert/strict');

const lab = require('../data/fixtures/lab-2026-09.json');
const {startSim, binrpcCall, xmlrpcCall, waitFor} = require('./helpers.js');
const {conditionValue, conditionHolds, endState} = require('../lib/device-logic.js');

const copy = (value) => JSON.parse(JSON.stringify(value));

/** The lab fixture with its links, the devices acting on their own. */
function startLab(options = {}) {
    return startSim({
        devices: copy(lab.devices),
        paramsetDescriptions: lab.paramsetDescriptions,
        links: copy(lab.links),
        config: {wiredListenPort: 0},
        ...options,
    });
}

// the lab fixture: an HmIPW-DRS8 (output 1: transmitter :1, A/B/C :2/:3/:4), an HmIP-PDT linked to
// a WRC2's keys, the HmIP-RCV-50's virtual keys; on rfd an HM-Sec-SC and an HM-LC-Sw1-Pl-2
const RCV = 'HmIP-RCV-1';
const DRS8_A = '00000000000014:2';
const PDT_A = '00000000000006:3';
const WRC2_KEY = '00000000000011:1';
const CONTACT = 'LAB0000003:1';
const SWITCH = 'LAB0000002:1';

describe('direct links (deviceLogic)', () => {
    let sim;
    let ports;

    before(async () => {
        ({sim, ports} = await startLab({deviceLogic: true}));
    });
    after(() => sim.close());

    it('a new HmIP key link toggles its receiver, a press over XML-RPC included (measured default)', async () => {
        sim.addLink('hmip', [`${RCV}:40`, DRS8_A]);
        const call = xmlrpcCall(ports.hmip);
        await call('setValue', [`${RCV}:40`, 'PRESS_SHORT', true]);
        assert.equal(sim.getValue('hmip', DRS8_A, 'STATE'), true);
        await call('setValue', [`${RCV}:40`, 'PRESS_SHORT', true]);
        assert.equal(sim.getValue('hmip', DRS8_A, 'STATE'), false);
        sim.removeLink('hmip', [`${RCV}:40`, DRS8_A]);
    });

    it('two senders on one channel do not combine: the last telegram wins (measured)', () => {
        const on = `${RCV}:46`;
        const off = `${RCV}:45`;
        sim.addLink('hmip', [on, '00000000000014:3']);
        sim.addLink('hmip', [off, '00000000000014:3']);
        // "Schalter ein" / "Schalter aus": both states jump to ON, both to OFF
        sim.putParamset('hmip', '00000000000014:3', on, {SHORT_JT_ON: 'ON', SHORT_JT_OFF: 'ON'});
        sim.putParamset('hmip', '00000000000014:3', off, {SHORT_JT_ON: 'OFF', SHORT_JT_OFF: 'OFF'});
        const state = () => sim.getValue('hmip', '00000000000014:3', 'STATE');

        sim.setValue('hmip', on, 'PRESS_SHORT', true);
        assert.equal(state(), true);
        sim.setValue('hmip', on, 'PRESS_SHORT', true);
        assert.equal(state(), true);
        sim.setValue('hmip', off, 'PRESS_SHORT', true);
        assert.equal(state(), false);
        sim.setValue('hmip', on, 'PRESS_SHORT', true);
        assert.equal(state(), true);
    });

    it("drives a dimmer from a fixture's link: ON_LEVEL on a short press, one step per long press", () => {
        sim.setValue('hmip', PDT_A, 'LEVEL', 0, {internal: true});
        sim.setValue('hmip', WRC2_KEY, 'PRESS_SHORT', true, {internal: true});
        assert.equal(sim.getValue('hmip', PDT_A, 'LEVEL'), 1);
        sim.setValue('hmip', WRC2_KEY, 'PRESS_SHORT', true, {internal: true});
        assert.equal(sim.getValue('hmip', PDT_A, 'LEVEL'), 0);

        // TOGGLE_DRIVE_LAST_DIR, the default long profile: every press reverses (measured: 20 % <-> 25 %)
        sim.setValue('hmip', PDT_A, 'LEVEL', 0.2, {internal: true});
        const levels = [];
        for (let press = 0; press < 3; press++) {
            sim.setValue('hmip', WRC2_KEY, 'PRESS_LONG', true, {internal: true});
            levels.push(sim.getValue('hmip', PDT_A, 'LEVEL'));
        }
        assert.deepEqual(levels, [0.25, 0.2, 0.25]);

        // dim up only: each press one DIM_STEP, up to DIM_MAX_LEVEL
        sim.putParamset('hmip', PDT_A, WRC2_KEY, {
            LONG_PROFILE_ACTION_TYPE: 'PROFILE_ACTION_TYPE_DRIVE_UP',
            LONG_DIM_STEP: 0.1,
            LONG_DIM_MAX_LEVEL: 0.4,
        });
        for (let press = 0; press < 4; press++) {
            sim.setValue('hmip', WRC2_KEY, 'PRESS_LONG', true, {internal: true});
        }
        assert.equal(sim.getValue('hmip', PDT_A, 'LEVEL'), 0.4);
    });

    it('ON_LEVEL 1.005 is the old level, OFF_LEVEL is honoured', () => {
        sim.putParamset('hmip', PDT_A, WRC2_KEY, {SHORT_ON_LEVEL: 1.005, SHORT_OFF_LEVEL: 0.1});
        sim.setValue('hmip', PDT_A, 'LEVEL', 0.6, {internal: true});
        sim.setValue('hmip', WRC2_KEY, 'PRESS_SHORT', true, {internal: true});
        assert.equal(sim.getValue('hmip', PDT_A, 'LEVEL'), 0.1);
        sim.setValue('hmip', PDT_A, 'LEVEL', 0, {internal: true});
        sim.setValue('hmip', WRC2_KEY, 'PRESS_SHORT', true, {internal: true});
        assert.equal(sim.getValue('hmip', PDT_A, 'LEVEL'), 0.6);
        sim.putParamset('hmip', PDT_A, WRC2_KEY, {SHORT_ON_LEVEL: 1, SHORT_OFF_LEVEL: 0});
    });

    it('runs ON_TIME as an off timer', async () => {
        const key = `${RCV}:41`;
        sim.addLink('hmip', [key, '00000000000014:6']);
        sim.putParamset('hmip', '00000000000014:6', key, {
            SHORT_JT_OFF: 'ON',
            SHORT_ON_TIME_BASE: 'BASE_100_MS',
            SHORT_ON_TIME_FACTOR: 2,
        });
        sim.setValue('hmip', key, 'PRESS_SHORT', true);
        assert.equal(sim.getValue('hmip', '00000000000014:6', 'STATE'), true);
        await waitFor(() => sim.getValue('hmip', '00000000000014:6', 'STATE') === false, {what: 'the off timer'});
    });

    it('a contact drives a BidCos switch by its condition table, over BIN-RPC', async () => {
        const call = binrpcCall(ports.rfd);
        await call('addLink', [CONTACT, SWITCH, 'contact', '']);
        // open (200) >= COND_VALUE_LO: OFF -> ON; closed (0) < COND_VALUE_LO: ON -> OFF
        await call('putParamset', [
            SWITCH,
            CONTACT,
            {SHORT_ACTION_TYPE: 1, SHORT_CT_OFF: 0, SHORT_CT_ON: 2, SHORT_JT_OFF: 2, SHORT_JT_ON: 4},
        ]);
        call.close();

        sim.setValue('rfd', SWITCH, 'STATE', false, {internal: true});
        sim.setValue('rfd', CONTACT, 'STATE', true, {internal: true});
        assert.equal(sim.getValue('rfd', SWITCH, 'STATE'), true);
        // open again while on: CT_ON (X < LO) does not hold, nothing happens
        sim.setValue('rfd', CONTACT, 'STATE', true, {internal: true});
        assert.equal(sim.getValue('rfd', SWITCH, 'STATE'), true);
        sim.setValue('rfd', CONTACT, 'STATE', false, {internal: true});
        assert.equal(sim.getValue('rfd', SWITCH, 'STATE'), false);

        // a value of the test's choosing
        assert.equal(sim.sendCondition('rfd', CONTACT, 120), 1);
        assert.equal(sim.getValue('rfd', SWITCH, 'STATE'), true);
        sim.sendCondition('rfd', CONTACT, 10);
        assert.equal(sim.getValue('rfd', SWITCH, 'STATE'), false);
    });

    it('a BidCos virtual key toggles to the counter; activateLinkParamset runs the profile', () => {
        sim.addLink('rfd', ['BidCoS-RF:2', SWITCH]);
        sim.putParamset('rfd', SWITCH, 'BidCoS-RF:2', {SHORT_ACTION_TYPE: 2});
        sim.setValue('rfd', SWITCH, 'STATE', false, {internal: true});
        sim.setValue('rfd', 'BidCoS-RF:2', 'PRESS_SHORT', true);
        assert.equal(sim.getValue('rfd', SWITCH, 'STATE'), true);
        sim.setValue('rfd', 'BidCoS-RF:2', 'PRESS_SHORT', true);
        assert.equal(sim.getValue('rfd', SWITCH, 'STATE'), false);
        sim.activateLinkParamset('rfd', [SWITCH, 'BidCoS-RF:2', false]);
        assert.equal(sim.getValue('rfd', SWITCH, 'STATE'), true);

        sim.putParamset('rfd', SWITCH, 'BidCoS-RF:2', {SHORT_ACTION_TYPE: 0});
        sim.setValue('rfd', 'BidCoS-RF:2', 'PRESS_SHORT', true);
        assert.equal(sim.getValue('rfd', SWITCH, 'STATE'), true, 'an inactive profile does nothing');
    });

    it('tells the registered client about the receiver', async () => {
        const binrpc = require('binrpc');
        const calls = [];
        const server = await new Promise((resolve) => {
            const created = binrpc.createServer({host: '127.0.0.1', port: 0}, () => resolve(created));
        });
        for (const method of ['listDevices', 'newDevices', 'event', 'system.multicall']) {
            server.on(method, (error, params, callback) => {
                calls.push({method, params});
                callback(null, method === 'listDevices' ? [] : '');
            });
        }
        server.on('NotFound', () => {});
        const call = binrpcCall(ports.rfd);
        await call('init', [`xmlrpc_bin://127.0.0.1:${server.server.address().port}`, 'links']);

        sim.addLink('rfd', ['BidCoS-RF:3', SWITCH]);
        sim.putParamset('rfd', SWITCH, 'BidCoS-RF:3', {SHORT_JT_OFF: 2, SHORT_JT_ON: 2});
        sim.setValue('rfd', SWITCH, 'STATE', false, {internal: true});
        await call('setValue', ['BidCoS-RF:3', 'PRESS_SHORT', true]);
        const switched = (entry) =>
            entry.methodName === 'event' &&
            entry.params[1] === SWITCH &&
            entry.params[2] === 'STATE' &&
            entry.params[3] === true;
        await waitFor(() => calls.some((c) => c.method === 'system.multicall' && c.params[0].some(switched)), {
            what: 'the receiver event',
        });
        await call('init', [`xmlrpc_bin://127.0.0.1:${server.server.address().port}`, '']);
        call.close();
        server.close();
    });
});

describe('direct links without deviceLogic', () => {
    it('do nothing: the receiver keeps its state (the default)', async () => {
        const {sim} = await startLab();
        sim.setValue('hmip', WRC2_KEY, 'PRESS_SHORT', true, {internal: true});
        assert.equal(sim.getValue('hmip', PDT_A, 'LEVEL'), 0);
        assert.throws(() => sim.sendCondition('rfd', CONTACT, 200), /deviceLogic is off/);
        sim.close();
    });

    it('interfaces.<iface>.deviceLogic switches one interface', async () => {
        const {sim} = await startLab({interfaces: {hmip: {deviceLogic: true}}});
        sim.setValue('hmip', WRC2_KEY, 'PRESS_SHORT', true, {internal: true});
        assert.equal(sim.getValue('hmip', PDT_A, 'LEVEL'), 1);
        assert.equal(sim.deviceLogicOn('rfd'), false);
        sim.close();
    });
});

describe('the link model', () => {
    it('reduces the jump targets to their end states', () => {
        for (const target of ['ON_DELAY', 'ONDELAY', 'RAMP_ON', 'RAMPON', 'ON', 'REFON']) {
            assert.equal(endState(target), 'ON', target);
        }
        for (const target of ['OFF_DELAY', 'OFFDELAY', 'RAMP_OFF', 'RAMPOFF', 'OFF', 'REFOFF']) {
            assert.equal(endState(target), 'OFF', target);
        }
        assert.equal(endState('NOP'), undefined);
        assert.equal(endState('NO_JUMP_IGNORE_COMMAND'), undefined);
    });

    it('evaluates the six condition table entries', () => {
        const table = [0, 1, 2, 3, 4, 5].map((index) =>
            [0, 50, 100, 200].map((x) => conditionHolds(index, x, 50, 100)),
        );
        assert.deepEqual(table, [
            [false, true, true, true],
            [false, false, true, true],
            [true, false, false, false],
            [true, true, false, false],
            [false, true, false, false],
            [true, false, true, true],
        ]);
        assert.equal(conditionHolds(9, 0, 50, 100), false);
    });

    it('derives a condition value from a sensor datapoint', () => {
        assert.equal(conditionValue({TYPE: 'BOOL'}, true), 200);
        assert.equal(conditionValue({TYPE: 'BOOL'}, false), 0);
        assert.equal(conditionValue({TYPE: 'ENUM', VALUE_LIST: ['CLOSED', 'TILTED', 'OPEN']}, 1), 100);
        assert.equal(conditionValue({TYPE: 'FLOAT', MAX: 1}, 0.5), 100);
        assert.equal(conditionValue({TYPE: 'INTEGER', MAX: 1000}, 900), 255);
        assert.equal(conditionValue(undefined, 'x'), 0);
    });
});
