#!/usr/bin/env node

'use strict';

/**
 * Builds `data/fixtures/universal-light.json`: the two HmIP devices with UNIVERSAL_LIGHT_RECEIVER
 * channels, an HmIP-RGBW (1.0.52; channel 0, the receivers 1 to 4, the week profile 5) and an
 * HmIP-DRG-DALI (1.4.8; channel 0, the receivers 1 to 48 - 1 to 32 the DALI devices, 33 to 48 the
 * DALI groups - and the week profile 49), from the device and paramset descriptions of pydevccu
 * (https://github.com/danielperna84/pydevccu, MIT), which are `listDevices` and
 * `getParamsetDescription` answers of a CCU's hmipserver. With `--paramsets` it also merges the
 * paramset descriptions into `data/paramset-descriptions.json`.
 *
 * The simulator keeps one description per device type, firmware, version and channel type, so a
 * channel type takes the description of its first channel: on the RGBW the channels differ only in
 * the default of `UNIVERSAL_LIGHT_MAX_CAPABILITIES` (channel 1 `DIMMER_RGBW`, the others
 * `INACTIVE`), which the fixture seeds as the stored MASTER value of channels 2 to 4; on the
 * DRG-DALI the group channels 33 to 48 lack the 16 `DALI_*` device parameters of the others, which
 * the simulator cannot tell apart.
 *
 * pydevccu has no description of the devices' own MASTER, which the fixture fills with the empty
 * struct hmipserver answers for an HmIP device, nor of the RGBW's own SERVICE (that one answers
 * `''`, a gap in the fixture).
 *
 * Addresses are replaced by `00000000000111`-style ones, the RF addresses by made-up numbers; types,
 * firmware, versions, flags and channel layouts stay.
 *
 * Usage:
 *   node tools/fixture-universal-light.js --pydevccu <pydevccu package dir> [--out <file>] [--paramsets]
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

/** The pydevccu devices and the addresses they get. */
const DEVICES = [
    {type: 'HmIP-RGBW', address: '00000000000111', rfAddress: 1048849},
    {type: 'HmIP-DRG-DALI', address: '00000000000112', rfAddress: 1048850},
];

function parseArgs(argv) {
    const args = {out: path.join(ROOT, 'data', 'fixtures', 'universal-light.json'), paramsets: false};
    for (let i = 0; i < argv.length; i++) {
        const name = argv[i].replace(/^--/, '');
        if (['pydevccu', 'out'].includes(name)) {
            args[name] = argv[++i];
        } else if (name === 'paramsets') {
            args.paramsets = true;
        } else {
            throw new Error(`unknown argument ${argv[i]}`);
        }
    }
    if (!args.pydevccu) {
        throw new Error('usage: fixture-universal-light.js --pydevccu <dir> [--out <file>] [--paramsets]');
    }
    return args;
}

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** The stored form of a parameter's default: an ENUM's index, anything else as it is. */
function storedDefault(parameter) {
    if (parameter.TYPE === 'ENUM' && Array.isArray(parameter.VALUE_LIST)) {
        return Number.isInteger(parameter.DEFAULT)
            ? parameter.DEFAULT
            : parameter.VALUE_LIST.indexOf(parameter.DEFAULT);
    }
    return parameter.DEFAULT;
}

function build(pydevccu) {
    const devices = [];
    const paramsetDescriptions = {};
    const paramsets = {};

    for (const {type, address, rfAddress} of DEVICES) {
        const list = readJson(path.join(pydevccu, 'device_descriptions', `${type}.json`));
        const descriptions = readJson(path.join(pydevccu, 'paramset_descriptions', `${type}.json`));
        const parent = list.find((entry) => !entry.PARENT);
        const rename = (text) => String(text).replace(parent.ADDRESS, address);

        // pydevccu recorded no device MASTER for these two; hmipserver answers an HmIP device's MASTER
        // with an empty struct (as pydevccu's DRBL4 has it), the parameters are on channel 0
        const own = descriptions[parent.ADDRESS] || (descriptions[parent.ADDRESS] = {});
        if ((parent.PARAMSETS || []).includes('MASTER') && !own.MASTER) {
            own.MASTER = {};
        }

        for (const entry of list) {
            devices.push({
                ...entry,
                ADDRESS: rename(entry.ADDRESS),
                PARENT: entry.PARENT ? rename(entry.PARENT) : '',
                CHILDREN: (entry.CHILDREN || []).map(rename),
                RF_ADDRESS: entry.PARENT ? 0 : rfAddress,
            });
            for (const [paramset, description] of Object.entries(descriptions[entry.ADDRESS] || {})) {
                const key = [
                    'HmIP-RF',
                    parent.TYPE,
                    parent.FIRMWARE,
                    parent.VERSION,
                    entry.PARENT ? entry.TYPE : '',
                    paramset,
                ].join('/');
                if (!paramsetDescriptions[key]) {
                    // the first channel's: see the comment at the top
                    paramsetDescriptions[key] = description;
                    continue;
                }
                if (paramset !== 'MASTER') {
                    continue;
                }
                // a channel whose MASTER differs only in defaults: seed them as stored values
                const first = paramsetDescriptions[key];
                const seeded = {};
                for (const [name, parameter] of Object.entries(description)) {
                    if (first[name] && first[name].DEFAULT !== parameter.DEFAULT) {
                        seeded[name] = storedDefault(parameter);
                    }
                }
                if (Object.keys(seeded).length > 0) {
                    paramsets[rename(entry.ADDRESS)] = {MASTER: seeded};
                }
            }
        }
    }

    return {
        _comment: [
            'HmIP devices with UNIVERSAL_LIGHT_RECEIVER channels: HmIP-RGBW 1.0.52 (receivers :1-:4, week profile :5) and',
            'HmIP-DRG-DALI 1.4.8 (receivers :1-:48, :33-:48 the DALI groups, week profile :49), with the descriptions of',
            "pydevccu (MIT, a CCU's hmipserver answers). One description per channel type (the first channel's); the RGBW's",
            'channels 2-4 start with UNIVERSAL_LIGHT_MAX_CAPABILITIES INACTIVE as on the device (seeded in paramsets).',
            'Generated by tools/fixture-universal-light.js; addresses replaced.',
        ],
        devices: {hmip: {devices}},
        paramsetDescriptions,
        paramsets: {hmip: paramsets},
    };
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    const fixture = build(args.pydevccu);
    fs.writeFileSync(args.out, JSON.stringify(fixture, null, 2) + '\n');
    console.log(`${args.out}: ${fixture.devices.hmip.devices.length} devices and channels`);
    if (args.paramsets) {
        const file = path.join(ROOT, 'data', 'paramset-descriptions.json');
        const bundled = readJson(file);
        let added = 0;
        for (const [key, description] of Object.entries(fixture.paramsetDescriptions)) {
            if (!bundled[key]) {
                added++;
            }
            bundled[key] = description;
        }
        fs.writeFileSync(file, JSON.stringify(bundled, null, 2));
        console.log(`${file}: ${added} descriptions added`);
    }
}

if (require.main === module) {
    main();
}

module.exports = {build};
