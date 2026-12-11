'use strict';

/**
 * Virtual actuator channels and their logic combination, pure.
 *
 * An HmIP or HmIPW actuator output is one `*_TRANSMITTER` channel (the real output, read only)
 * followed by three `*_VIRTUAL_RECEIVER` channels - A, B, C - that links, programs and the week
 * program set. The device combines their levels into the output as `(((0 o A) o B) o C)`, each
 * `o` the rule (`LOGIC_COMBINATION` in the channel's MASTER) of the channel on its right. A BidCos
 * dimmer has its real `DIMMER` channel(s) first and the `VIRTUAL_DIMMER` channels behind them.
 *
 * The functions are the same as homematic-device-config's `simple/virtual.ts`, whose conformance
 * cases (`fixtures/cases/virtual.json`) the tests run against them.
 */

/** The letters eQ-3 gives the three virtual channels of an output. */
const VIRTUAL_LETTERS = ['A', 'B', 'C'];

/** The 17 rules in enum order; the same on HmIP and BidCos. */
const LOGIC_RULES = [
    'LOGIC_INACTIVE',
    'LOGIC_OR',
    'LOGIC_AND',
    'LOGIC_XOR',
    'LOGIC_NOR',
    'LOGIC_NAND',
    'LOGIC_ORINVERS',
    'LOGIC_ANDINVERS',
    'LOGIC_PLUS',
    'LOGIC_MINUS',
    'LOGIC_MUL',
    'LOGIC_PLUSINVERS',
    'LOGIC_MINUSINVERS',
    'LOGIC_MULINVERS',
    'LOGIC_INVERSPLUS',
    'LOGIC_INVERSMINUS',
    'LOGIC_INVERSMUL',
];

/** Whether a channel type is a virtual receiver channel of an actuator output. */
function isVirtualReceiverType(type) {
    const name = String(type || '');
    return name.endsWith('_VIRTUAL_RECEIVER') || name === 'VIRTUAL_DIMMER' || name.startsWith('VIRTUAL_DUAL_WHITE');
}

/** What an output switches: 'switch', 'dimmer', 'shutter', 'blind' or 'other'. */
function virtualFamily(type) {
    const name = String(type || '');
    if (name.startsWith('SWITCH_') || name.startsWith('WATER_SWITCH_') || name.startsWith('ALARM_SWITCH_')) {
        return 'switch';
    }
    if (name.startsWith('DIMMER_') || name === 'VIRTUAL_DIMMER' || name.startsWith('VIRTUAL_DUAL_WHITE')) {
        return 'dimmer';
    }
    if (name.startsWith('SHUTTER_')) {
        return 'shutter';
    }
    if (name.startsWith('BLIND_')) {
        return 'blind';
    }
    return 'other';
}

function channelIndex(channel) {
    if (typeof channel.INDEX === 'number') {
        return channel.INDEX;
    }
    const at = String(channel.ADDRESS).lastIndexOf(':');
    return at < 0 ? -1 : Number(String(channel.ADDRESS).slice(at + 1));
}

function output(run, transmitter) {
    return {
        ...(transmitter === undefined ? {} : {transmitter}),
        family: virtualFamily(run[0].TYPE),
        channels: run.map((channel, position) => ({
            address: channel.ADDRESS,
            type: channel.TYPE,
            ...(VIRTUAL_LETTERS[position] === undefined ? {} : {letter: VIRTUAL_LETTERS[position]}),
            position,
        })),
        combinable: run.length > 1,
    };
}

/** A BidCos run: split evenly over the device's real `DIMMER` channels, which come first. */
function bidcosOutputs(run, sorted) {
    const real = sorted.filter((channel) => channel.TYPE === 'DIMMER' || String(channel.TYPE).startsWith('DUAL_WHITE'));
    const count = real.length > 0 && run.length % real.length === 0 ? real.length : 1;
    const size = run.length / count;
    return Array.from({length: count}, (_, at) =>
        output(run.slice(at * size, (at + 1) * size), count === real.length && real[at] ? real[at].ADDRESS : undefined),
    );
}

/**
 * The outputs of one device with their virtual channels, in channel order: runs of virtual
 * receiver channels of one type, the `*_TRANSMITTER` before a run its transmitter.
 * @param {object[]} channels the device's channel descriptions, in any order
 * @returns {Array<{transmitter?: string, family: string, channels: object[], combinable: boolean}>}
 */
function virtualOutputs(channels) {
    const sorted = [...channels]
        .filter((channel) => channel && channelIndex(channel) >= 0)
        .sort((a, b) => channelIndex(a) - channelIndex(b));
    const outputs = [];
    let run = [];
    const flush = () => {
        if (run.length === 0) {
            return;
        }
        const first = run[0];
        if (first.TYPE === 'VIRTUAL_DIMMER' || String(first.TYPE).startsWith('VIRTUAL_DUAL_WHITE')) {
            outputs.push(...bidcosOutputs(run, sorted));
        } else {
            const before = sorted[sorted.indexOf(first) - 1];
            const transmitter = before && String(before.TYPE).endsWith('_TRANSMITTER') ? before.ADDRESS : undefined;
            outputs.push(output(run, transmitter));
        }
        run = [];
    };
    for (const channel of sorted) {
        const previous = run[run.length - 1];
        if (!isVirtualReceiverType(channel.TYPE)) {
            flush();
            continue;
        }
        if (previous && (previous.TYPE !== channel.TYPE || channelIndex(channel) !== channelIndex(previous) + 1)) {
            flush();
        }
        run.push(channel);
    }
    flush();
    return outputs;
}

/** A rule from what getParamset answers (the index) or its name; undefined for anything else. */
function ruleOf(value) {
    if (typeof value === 'number') {
        return LOGIC_RULES[value];
    }
    return LOGIC_RULES.includes(value) ? value : undefined;
}

/**
 * One step of the combination: the result so far `r` combined with this channel's level `x`
 * (both 0..1) by this channel's rule.
 */
function combineLevel(rule, r, x) {
    switch (rule) {
        case 'LOGIC_INACTIVE':
            return r;
        case 'LOGIC_OR':
            return Math.max(r, x);
        case 'LOGIC_AND':
            return Math.min(r, x);
        case 'LOGIC_XOR':
            return r === 0 ? x : x === 0 ? r : 0;
        case 'LOGIC_NOR':
            return 1 - Math.max(r, x);
        case 'LOGIC_NAND':
            return 1 - Math.min(r, x);
        case 'LOGIC_ORINVERS':
            return Math.max(r, 1 - x);
        case 'LOGIC_ANDINVERS':
            return Math.min(r, 1 - x);
        case 'LOGIC_PLUS':
            return Math.min(1, r + x);
        case 'LOGIC_MINUS':
            return Math.max(0, r - x);
        case 'LOGIC_MUL':
            return r * x;
        case 'LOGIC_PLUSINVERS':
            return Math.min(1, r + (1 - x));
        case 'LOGIC_MINUSINVERS':
            return Math.max(0, r - (1 - x));
        case 'LOGIC_MULINVERS':
            return r * (1 - x);
        case 'LOGIC_INVERSPLUS':
            return 1 - Math.min(1, r + x);
        case 'LOGIC_INVERSMINUS':
            return 1 - Math.max(0, r - x);
        case 'LOGIC_INVERSMUL':
            return 1 - r * x;
        default:
            throw new Error(`unknown rule ${rule}`);
    }
}

/**
 * The output of a group: `(((0 o A) o B) o C)` over the channels' rules and levels in group
 * order, rounded to the 0.5 % a level can hold.
 * @param {Array<{rule: string, level: number}>} steps
 * @returns {number}
 */
function combineLevels(steps) {
    const result = steps.reduce((r, step) => combineLevel(step.rule, r, step.level), 0);
    return Math.round(result * 200) / 200;
}

/**
 * The channels a week program entry's `WP_TARGET_CHANNELS` bits address: bit n is the device's
 * n-th virtual channel in channel order (measured on an HmIPW-DRS8; the WebUI's
 * `getWPVirtualChannels` counts the same channel types).
 * @param {object[]} channels the device's channel descriptions
 * @returns {string[]} channel addresses, bit 0 first
 */
function weekProgramTargets(channels) {
    const kinds = [
        '_VIRTUAL_RECEIVER',
        'ACCESS_RECEIVER',
        'ACCESS_TRANSCEIVER',
        'DOOR_LOCK_STATE_TRANSMITTER',
        'OPTICAL_SIGNAL_RECEIVER',
        'PERMISSION_TRANSCEIVER',
        'SWITCH_TRANSCEIVER',
        'AUTO_RELOCK_TRANSCEIVER',
        'DOOR_LOCK_TRANSCEIVER',
    ];
    return [...channels]
        .filter((channel) => channel && channelIndex(channel) >= 0)
        .sort((a, b) => channelIndex(a) - channelIndex(b))
        .filter((channel) => kinds.some((kind) => String(channel.TYPE).includes(kind)))
        .map((channel) => channel.ADDRESS);
}

module.exports = {
    VIRTUAL_LETTERS,
    LOGIC_RULES,
    isVirtualReceiverType,
    virtualFamily,
    virtualOutputs,
    ruleOf,
    combineLevel,
    combineLevels,
    weekProgramTargets,
};
