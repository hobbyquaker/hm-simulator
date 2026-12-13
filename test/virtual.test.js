'use strict';

const {describe, it, before, after} = require('node:test');
const assert = require('node:assert/strict');

const lab = require('../data/fixtures/lab-2026-09.json');
const {startSim, xmlrpcCall, waitFor} = require('./helpers.js');
const {
    virtualOutputs,
    combineLevels,
    combineLevel,
    ruleOf,
    weekProgramTargets,
    LOGIC_RULES,
} = require('../lib/virtual.js');

/**
 * homematic-device-config's conformance cases for virtual channels (`fixtures/cases/virtual.json`,
 * MIT), copied unchanged from its commit cd5dfbc: the 17 rules at six level pairs, eQ-3's worked
 * example, the cases measured on a lab system, and the output groups of five device layouts. The
 * simulator's devices have to compute what that package's engine computes.
 */
const CASES = require('./data/hdc-virtual-cases.json').cases;

const copy = (value) => JSON.parse(JSON.stringify(value));

// the lab fixture: an HmIP-PDT (transmitter :2, A/B/C :3/:4/:5), an HmIPW-DRS8 (output 1: :1 and
// :2/:3/:4, output 2: :5 and :6/:7/:8, week profile :33), an HmIP-BBL (:3 and :4/:5/:6)
const PDT = '00000000000006';
const DRS8 = '00000000000014';
const BBL = '00000000000004';
const LETTERS = ['A', 'B', 'C'];

describe('virtual channels: the conformance cases', () => {
    it('has the cases it pins', () => {
        assert.ok(CASES.filter((c) => c.input.op === 'combine').length >= 100);
        assert.ok(CASES.filter((c) => c.input.op === 'outputs').length >= 5);
        assert.equal(LOGIC_RULES.length, 17);
    });

    for (const testCase of CASES.filter((c) => c.input.op === 'outputs')) {
        it(`groups ${testCase.id}`, () => {
            assert.deepEqual(virtualOutputs(testCase.input.channels), testCase.expect);
        });
    }

    it('combines every case as the engine does', () => {
        for (const testCase of CASES.filter((c) => c.input.op === 'combine')) {
            assert.equal(combineLevels(testCase.input.steps), testCase.expect, testCase.id);
        }
    });

    it('reads a rule from its index or name', () => {
        assert.equal(ruleOf(7), 'LOGIC_ANDINVERS');
        assert.equal(ruleOf('LOGIC_XOR'), 'LOGIC_XOR');
        assert.equal(ruleOf(99), undefined);
        assert.equal(ruleOf('LOGIC_FOO'), undefined);
        assert.throws(() => combineLevel('LOGIC_FOO', 0, 0), /unknown rule/);
    });
});

describe('virtual channels in the simulated devices (deviceLogic)', () => {
    let sim;
    let ports;

    before(async () => {
        ({sim, ports} = await startSim({
            devices: copy(lab.devices),
            paramsetDescriptions: lab.paramsetDescriptions,
            links: copy(lab.links),
            deviceLogic: true,
        }));
    });
    after(() => sim.close());

    /** Rules first, then the levels A, B, C: the output is evaluated at the level changes. */
    function drive(device, first, steps, datapoint = 'LEVEL') {
        for (let at = 0; at < 3; at++) {
            sim.putParamset('hmip', `${device}:${first + at}`, 'MASTER', {
                LOGIC_COMBINATION: steps[at] ? steps[at].rule : 'LOGIC_INACTIVE',
            });
        }
        // the device recomputes only at a real level change, so each level goes through its opposite
        for (let at = 0; at < 3; at++) {
            const level = steps[at] ? steps[at].level : 0;
            const other = level > 0 ? 0 : 1;
            for (const value of [other, level]) {
                sim.setValue('hmip', `${device}:${first + at}`, datapoint, datapoint === 'STATE' ? value > 0 : value);
            }
        }
    }

    it("makes an HmIP-PDT's transmitter report every combine case", () => {
        for (const testCase of CASES.filter((c) => c.input.op === 'combine')) {
            drive(PDT, 3, testCase.input.steps);
            assert.equal(sim.getValue('hmip', `${PDT}:2`, 'LEVEL'), testCase.expect, testCase.id);
        }
    });

    it("makes an HmIPW-DRS8's switch output follow the on/off cases", () => {
        const binary = CASES.filter(
            (c) => c.input.op === 'combine' && c.input.steps.every((step) => step.level === 0 || step.level === 1),
        );
        assert.ok(binary.length > 60);
        for (const testCase of binary) {
            drive(DRS8, 2, testCase.input.steps, 'STATE');
            assert.equal(sim.getValue('hmip', `${DRS8}:1`, 'STATE'), testCase.expect > 0, testCase.id);
        }
    });

    it('groups the outputs of the lab devices as the engine does', () => {
        for (const device of [PDT, DRS8, BBL]) {
            const expected = CASES.find(
                (c) => c.input.op === 'outputs' && c.input.channels[0].ADDRESS.startsWith(device),
            );
            const outputs = sim.getOutputs('hmip', device);
            const expect = expected
                ? expected.expect
                : virtualOutputs(sim.devices.hmip.devices.filter((channel) => channel.PARENT === device));
            assert.equal(outputs.length, expect.length, device);
            outputs.forEach((output, at) => {
                assert.equal(output.transmitter, expect[at].transmitter);
                assert.equal(output.family, expect[at].family);
                assert.deepEqual(
                    output.channels.map((channel) => channel.letter),
                    LETTERS.slice(0, output.channels.length),
                );
            });
        }
        const [pdt] = sim.getOutputs('hmip', `${PDT}:4`);
        assert.ok(LOGIC_RULES.includes(pdt.channels[0].rule));
        assert.equal(typeof pdt.level, 'number');
    });

    it('applies a changed rule only at the next level change (measured)', () => {
        drive(
            DRS8,
            6,
            [
                {rule: 'LOGIC_OR', level: 1},
                {rule: 'LOGIC_OR', level: 0},
            ],
            'STATE',
        );
        assert.equal(sim.getValue('hmip', `${DRS8}:5`, 'STATE'), true);
        sim.putParamset('hmip', `${DRS8}:7`, 'MASTER', {LOGIC_COMBINATION: 'LOGIC_AND'});
        assert.equal(sim.getValue('hmip', `${DRS8}:5`, 'STATE'), true, 'not at once');
        sim.setValue('hmip', `${DRS8}:8`, 'STATE', false);
        assert.equal(sim.getValue('hmip', `${DRS8}:5`, 'STATE'), true, 'not at an unchanged level');
        sim.setValue('hmip', `${DRS8}:7`, 'STATE', true);
        sim.setValue('hmip', `${DRS8}:7`, 'STATE', false);
        assert.equal(sim.getValue('hmip', `${DRS8}:5`, 'STATE'), false, 'at the next level change');
        sim.putParamset('hmip', `${DRS8}:7`, 'MASTER', {LOGIC_COMBINATION: 'LOGIC_OR'});
    });

    it('leaves the output alone when a client writes an unchanged level after a rule change (measured)', async () => {
        drive(
            DRS8,
            6,
            [
                {rule: 'LOGIC_OR', level: 1},
                {rule: 'LOGIC_OR', level: 1},
            ],
            'STATE',
        );
        assert.equal(sim.getValue('hmip', `${DRS8}:5`, 'STATE'), true);
        sim.putParamset('hmip', `${DRS8}:7`, 'MASTER', {LOGIC_COMBINATION: 'LOGIC_XOR'});
        const call = xmlrpcCall(ports.hmip);
        // "apply now" by sending A's and B's levels again: the real device does nothing
        await call('setValue', [`${DRS8}:6`, 'STATE', true]);
        await call('setValue', [`${DRS8}:7`, 'STATE', true]);
        assert.equal(sim.getValue('hmip', `${DRS8}:5`, 'STATE'), true);
        await call('setValue', [`${DRS8}:7`, 'STATE', false]);
        await call('setValue', [`${DRS8}:7`, 'STATE', true]);
        assert.equal(sim.getValue('hmip', `${DRS8}:5`, 'STATE'), false, '1 XOR 1 at a real change');
        sim.putParamset('hmip', `${DRS8}:7`, 'MASTER', {LOGIC_COMBINATION: 'LOGIC_OR'});
    });

    it('a link to A drives the output; a client writes B over XML-RPC', async () => {
        drive(PDT, 3, [
            {rule: 'LOGIC_OR', level: 0},
            {rule: 'LOGIC_OR', level: 0},
            {rule: 'LOGIC_ANDINVERS', level: 0},
        ]);
        sim.setValue('hmip', '00000000000011:1', 'PRESS_SHORT', true, {internal: true});
        assert.equal(sim.getValue('hmip', `${PDT}:3`, 'LEVEL'), 1);
        assert.equal(sim.getValue('hmip', `${PDT}:2`, 'LEVEL'), 1);
        const call = xmlrpcCall(ports.hmip);
        // C on ANDINVERS at 80 %: the output is capped at 20 %
        await call('setValue', [`${PDT}:5`, 'LEVEL', 0.8]);
        assert.equal(sim.getValue('hmip', `${PDT}:2`, 'LEVEL'), 0.2);
        const [output] = sim.getOutputs('hmip', PDT);
        assert.deepEqual(
            output.channels.map(({rule, level}) => [rule, level]),
            [
                ['LOGIC_OR', 1],
                ['LOGIC_OR', 0],
                ['LOGIC_ANDINVERS', 0.8],
            ],
        );
        assert.equal(output.level, 0.2);
    });

    it("combines a blind's LEVEL_2 by LOGIC_COMBINATION_2", () => {
        for (let at = 0; at < 3; at++) {
            sim.putParamset('hmip', `${BBL}:${4 + at}`, 'MASTER', {
                LOGIC_COMBINATION: 'LOGIC_OR',
                LOGIC_COMBINATION_2: at === 1 ? 'LOGIC_AND' : 'LOGIC_OR',
            });
        }
        sim.setValue('hmip', `${BBL}:4`, 'LEVEL_2', 0.7);
        sim.setValue('hmip', `${BBL}:5`, 'LEVEL_2', 0.3);
        sim.setValue('hmip', `${BBL}:4`, 'LEVEL', 0.6);
        assert.equal(sim.getValue('hmip', `${BBL}:3`, 'LEVEL'), 0.6);
        assert.equal(sim.getValue('hmip', `${BBL}:3`, 'LEVEL_2'), 0.3);
    });

    it('runs a week program entry on the virtual channel its target bit names (measured: bit 4 = :7)', () => {
        assert.deepEqual(
            weekProgramTargets(sim.devices.hmip.devices.filter((channel) => channel.PARENT === DRS8)).slice(0, 5),
            [`${DRS8}:2`, `${DRS8}:3`, `${DRS8}:4`, `${DRS8}:6`, `${DRS8}:7`],
        );
        drive(
            DRS8,
            6,
            [
                {rule: 'LOGIC_OR', level: 0},
                {rule: 'LOGIC_OR', level: 0},
                {rule: 'LOGIC_OR', level: 0},
            ],
            'STATE',
        );
        const entry = (hour, minute, level) => ({
            WP_WEEKDAY: 127,
            WP_CONDITION: 'FIXED',
            WP_FIXED_HOUR: hour,
            WP_FIXED_MINUTE: minute,
            WP_LEVEL: level,
            WP_TARGET_CHANNELS: 16,
        });
        const set = {};
        for (const [number, values] of [
            [1, entry(8, 24, 1)],
            [2, entry(8, 25, 0)],
        ]) {
            for (const [name, value] of Object.entries(values)) {
                set[`0${number}_${name}`] = value;
            }
        }
        sim.putParamset('hmip', `${DRS8}:33`, 'MASTER', set);

        assert.deepEqual(sim.runWeekPrograms('hmip', new Date(2026, 11, 14, 8, 23)), []);
        assert.deepEqual(sim.runWeekPrograms('hmip', new Date(2026, 11, 14, 8, 24)), [
            {address: `${DRS8}:33`, entry: 1},
        ]);
        assert.equal(sim.getValue('hmip', `${DRS8}:7`, 'STATE'), true);
        assert.equal(sim.getValue('hmip', `${DRS8}:5`, 'STATE'), true);
        assert.equal(sim.getValue('hmip', `${DRS8}:6`, 'STATE'), false, 'A untouched');
        sim.runWeekPrograms('hmip', new Date(2026, 11, 14, 8, 25).getTime());
        assert.equal(sim.getValue('hmip', `${DRS8}:5`, 'STATE'), false);

        // only Mondays (bit 1): not on a Sunday; fired by hand whatever the time
        sim.putParamset('hmip', `${DRS8}:33`, 'MASTER', {'01_WP_WEEKDAY': 2});
        assert.deepEqual(sim.runWeekPrograms('hmip', new Date(2026, 11, 13, 8, 24)), []);
        assert.deepEqual(sim.fireWeekProgramEntry('hmip', `${DRS8}:33`, 1), [`${DRS8}:7`]);
        assert.equal(sim.getValue('hmip', `${DRS8}:5`, 'STATE'), true);
        assert.throws(() => sim.fireWeekProgramEntry('hmip', `${DRS8}:33`, 999), /no week program entry/);
    });

    it('a week program entry with a duration switches off again', async () => {
        sim.putParamset('hmip', `${DRS8}:33`, 'MASTER', {
            '03_WP_WEEKDAY': 127,
            '03_WP_LEVEL': 1,
            '03_WP_TARGET_CHANNELS': 2 ** 5,
            '03_WP_DURATION_BASE': 'BASE_100_MS',
            '03_WP_DURATION_FACTOR': 2,
        });
        assert.deepEqual(sim.fireWeekProgramEntry('hmip', `${DRS8}:33`, 3), [`${DRS8}:8`]);
        assert.equal(sim.getValue('hmip', `${DRS8}:8`, 'STATE'), true);
        await waitFor(() => sim.getValue('hmip', `${DRS8}:8`, 'STATE') === false, {what: 'the end of the duration'});
    });
});

describe('virtual channels: options', () => {
    it('the transmitter reports after its EVENT_DELAY with transmitterEventDelay', async () => {
        const {sim} = await startSim({
            devices: copy(lab.devices),
            paramsetDescriptions: lab.paramsetDescriptions,
            deviceLogic: true,
            interfaces: {hmip: {transmitterEventDelay: true}},
        });
        sim.putParamset('hmip', `${DRS8}:1`, 'MASTER', {EVENT_DELAY_UNIT: '100MS', EVENT_DELAY_VALUE: 3});
        sim.setValue('hmip', `${DRS8}:2`, 'STATE', true);
        assert.equal(sim.getValue('hmip', `${DRS8}:1`, 'STATE'), false, 'not yet');
        await waitFor(() => sim.getValue('hmip', `${DRS8}:1`, 'STATE') === true, {what: 'the delayed report'});
        sim.close();
    });

    it('without deviceLogic the transmitter does not follow, and the week program calls refuse', async () => {
        const {sim} = await startSim({devices: copy(lab.devices), paramsetDescriptions: lab.paramsetDescriptions});
        sim.setValue('hmip', `${DRS8}:2`, 'STATE', true);
        assert.equal(sim.getValue('hmip', `${DRS8}:1`, 'STATE'), false);
        assert.throws(() => sim.runWeekPrograms('hmip'), /deviceLogic is off/);
        assert.throws(() => sim.fireWeekProgramEntry('hmip', `${DRS8}:33`, 1), /deviceLogic is off/);
        sim.close();
    });

    it('a BidCos dimmer combines its real channel and its VIRTUAL_DIMMER channels; getOutputs reports it', async () => {
        const device = {
            ADDRESS: 'DIM0000001',
            TYPE: 'HM-LC-Dim1TPBU-FM',
            FIRMWARE: '2.2',
            VERSION: 13,
            PARAMSETS: ['MASTER'],
            CHILDREN: ['DIM0000001:0', 'DIM0000001:1', 'DIM0000001:2', 'DIM0000001:3'],
        };
        const channel = (index, type) => ({
            ADDRESS: `DIM0000001:${index}`,
            TYPE: type,
            INDEX: index,
            PARENT: 'DIM0000001',
            PARENT_TYPE: 'HM-LC-Dim1TPBU-FM',
            VERSION: 13,
            PARAMSETS: index === 0 ? ['MASTER', 'VALUES'] : ['LINK', 'MASTER', 'VALUES'],
        });
        const {sim} = await startSim({
            devices: {
                rfd: {
                    devices: [
                        device,
                        channel(0, 'MAINTENANCE'),
                        channel(1, 'DIMMER'),
                        channel(2, 'VIRTUAL_DIMMER'),
                        channel(3, 'VIRTUAL_DIMMER'),
                    ],
                },
                hmip: {devices: []},
            },
            paramsetDescriptions: undefined,
            deviceLogic: true,
        });
        sim.putParamset('rfd', 'DIM0000001:3', 'MASTER', {LOGIC_COMBINATION: 'LOGIC_MUL'});
        sim.setValue('rfd', 'DIM0000001:1', 'LEVEL', 0.8);
        sim.setValue('rfd', 'DIM0000001:3', 'LEVEL', 0.5);
        const [output] = sim.getOutputs('rfd', 'DIM0000001');
        assert.equal(output.transmitter, 'DIM0000001:1');
        assert.deepEqual(output.combines, ['DIM0000001:1', 'DIM0000001:2', 'DIM0000001:3']);
        assert.equal(output.level, 0.4);
        assert.equal(sim.getValue('rfd', 'DIM0000001:1', 'LEVEL'), 0.8, 'the real channel keeps its own level');
        sim.close();
    });
});
