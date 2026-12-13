'use strict';

const {describe, it, before, after} = require('node:test');
const assert = require('node:assert/strict');

const lab = require('../data/fixtures/lab-2026-09.json');
const {startSim, binrpcCall, xmlrpcCall} = require('./helpers.js');

const copy = (value) => JSON.parse(JSON.stringify(value));

// the lab's HM-LC-Sw1-Pl-2 and its device-internal link :1 -> :1
const SWITCH = 'LAB0000002:1';
const TIMES = ['SHORT_ON_TIME', 'LONG_ON_TIME', 'SHORT_OFF_TIME', 'LONG_OFF_TIME'];
const NOT_USED = 111600;

/**
 * A parameter's SPECIAL value outside MIN..MAX - a BidCos time's NOT_USED 111600 with MAX 108000 -
 * is a valid value: rfd 3.89.x took a putParamset of the whole link with all four times at 111600,
 * read it back unchanged and raised no CONFIG_PENDING (measured on a lab HM-LC-Sw1-Pl-2).
 */
describe('SPECIAL values outside MIN..MAX', () => {
    let sim;
    let ports;
    let rfd;

    before(async () => {
        ({sim, ports} = await startSim({
            devices: copy(lab.devices),
            paramsetDescriptions: lab.paramsetDescriptions,
            links: copy(lab.links),
        }));
        rfd = binrpcCall(ports.rfd);
    });
    after(() => {
        rfd.close();
        sim.close();
    });

    it('putParamset of a link accepts NOT_USED and reads it back (rfd, binrpc)', async () => {
        const set = Object.fromEntries(TIMES.map((name) => [name, NOT_USED]));
        assert.equal(await rfd('putParamset', [SWITCH, SWITCH, set]), '');
        const paramset = await rfd('getParamset', [SWITCH, SWITCH]);
        for (const name of TIMES) {
            assert.equal(paramset[name], NOT_USED, name);
        }
    });

    it('the same over XML-RPC with explicit doubles', async () => {
        const call = xmlrpcCall(ports.rfd);
        assert.equal(await call('putParamset', [SWITCH, SWITCH, {SHORT_ON_TIME: {explicitDouble: NOT_USED}}]), '');
        assert.equal((await call('getParamset', [SWITCH, SWITCH])).SHORT_ON_TIME, NOT_USED);
    });

    it('still refuses a value outside MIN..MAX that is no SPECIAL value', async () => {
        const answer = await rfd('putParamset', [SWITCH, SWITCH, {SHORT_ON_TIME: 111599}]);
        assert.ok(answer && answer.faultCode, JSON.stringify(answer));
    });

    it('setValue takes a SPECIAL value the same way', () => {
        const description = {
            ON_TIME: {
                TYPE: 'FLOAT',
                OPERATIONS: 3,
                MIN: 0,
                MAX: 108000,
                DEFAULT: 0,
                SPECIAL: [{ID: 'NOT_USED', VALUE: NOT_USED}],
            },
        };
        const {castValue} = require('../lib/validate.js');
        const fault = (name, text) => Object.assign(new Error(text), {name});
        assert.equal(castValue(description, 'ON_TIME', NOT_USED, fault), NOT_USED);
        assert.throws(() => castValue(description, 'ON_TIME', 108001, fault));
    });
});
