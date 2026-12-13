'use strict';

const {describe, it, before, after} = require('node:test');
const assert = require('node:assert/strict');

const light = require('../data/fixtures/universal-light.json');
const bundled = require('../data/paramset-descriptions.json');
const {startSim, xmlrpcCall} = require('./helpers.js');

const copy = (value) => JSON.parse(JSON.stringify(value));

const RGBW = '00000000000111';
const DALI = '00000000000112';

/** `data/fixtures/universal-light.json`: an HmIP-RGBW and an HmIP-DRG-DALI, as hmipserver describes them. */
describe('the universal-light fixture', () => {
    let context;
    let call;

    before(async () => {
        context = await startSim({
            devices: copy(light.devices),
            paramsetDescriptions: light.paramsetDescriptions,
            paramsets: light.paramsets,
            paramsetFallback: false,
        });
        call = xmlrpcCall(context.xmlrpcPort);
    });

    after(async () => {
        await context.sim.close();
    });

    it('has the devices with their real channel layouts', async () => {
        const list = await call('listDevices', []);
        const types = (address) =>
            list
                .filter((entry) => entry.PARENT === address)
                .sort((a, b) => a.INDEX - b.INDEX)
                .map((entry) => entry.TYPE);
        const receivers = (count) => Array.from({length: count}, () => 'UNIVERSAL_LIGHT_RECEIVER');
        assert.deepEqual(types(RGBW), ['MAINTENANCE', ...receivers(4), 'UNIVERSAL_LIGHT_WEEK_PROFILE']);
        assert.deepEqual(types(DALI), ['MAINTENANCE', ...receivers(48), 'UNIVERSAL_LIGHT_WEEK_PROFILE']);
        const rgbw = await call('getDeviceDescription', [RGBW]);
        assert.equal(rgbw.FIRMWARE, '1.0.52');
        assert.equal((await call('getDeviceDescription', [DALI])).FIRMWARE, '1.4.8');
    });

    it('describes every paramset a channel lists', async () => {
        for (const entry of light.devices.hmip.devices) {
            for (const paramset of entry.PARAMSETS) {
                if (entry.ADDRESS === RGBW && paramset === 'SERVICE') {
                    continue; // pydevccu recorded none
                }
                const description = await call('getParamsetDescription', [entry.ADDRESS, paramset]);
                assert.equal(typeof description, 'object', `${entry.ADDRESS} ${paramset}`);
            }
        }
        assert.deepEqual(await call('getParamsetDescription', [RGBW, 'MASTER']), {});
        const master = await call('getParamsetDescription', [`${RGBW}:1`, 'MASTER']);
        assert.ok(master.UNIVERSAL_LIGHT_MAX_CAPABILITIES);
        const dali = await call('getParamsetDescription', [`${DALI}:1`, 'MASTER']);
        assert.ok(dali.DALI_ADDRESS);
    });

    it("starts the RGBW's channels 2 to 4 inactive, channel 1 as an RGBW dimmer", async () => {
        const list =
            light.paramsetDescriptions['HmIP-RF/HmIP-RGBW/1.0.52/1/UNIVERSAL_LIGHT_RECEIVER/MASTER']
                .UNIVERSAL_LIGHT_MAX_CAPABILITIES.VALUE_LIST;
        const capability = async (channel) =>
            list[(await call('getParamset', [`${RGBW}:${channel}`, 'MASTER'])).UNIVERSAL_LIGHT_MAX_CAPABILITIES];
        assert.equal(await capability(1), 'DIMMER_RGBW');
        for (const channel of [2, 3, 4]) {
            assert.equal(await capability(channel), 'INACTIVE');
        }
    });

    it('takes a level, hue and saturation on a receiver', async () => {
        assert.equal(await call('setValue', [`${RGBW}:1`, 'HUE', 200]), '');
        assert.equal(await call('setValue', [`${RGBW}:1`, 'SATURATION', {explicitDouble: 0.5}]), '');
        assert.equal(await call('setValue', [`${RGBW}:1`, 'LEVEL', {explicitDouble: 0.7}]), '');
        const values = await call('getParamset', [`${RGBW}:1`, 'VALUES']);
        assert.equal(values.HUE, 200);
        assert.equal(values.LEVEL, 0.7);
        assert.equal(await call('getValue', [`${DALI}:7`, 'LEVEL']), 0);
    });

    it('is in the bundled descriptions', () => {
        for (const [key, description] of Object.entries(light.paramsetDescriptions)) {
            assert.deepEqual(bundled[key], description, key);
        }
    });
});
