'use strict';

const {isVirtualReceiverType, virtualOutputs, ruleOf, combineLevels, weekProgramTargets} = require('./virtual.js');

/**
 * What the devices do on their own once the interface process has told them: direct links, the
 * logic combination of virtual actuator channels, week programs.
 *
 * When a sender channel fires - a key press, a virtual key pressed over RPC, a contact or input
 * reporting a new state - every link with that sender runs in its receiver, by the receiver's
 * LINK paramset for the sender: the profile action type, the jump table reduced to its end state
 * (`*_JT_*`: the delays and ramps are skipped), `ON_LEVEL`/`OFF_LEVEL`, the condition table
 * (`CT_*` against `COND_VALUE_LO/HI`) for a sensor's value, `ON_TIME` as an off timer. Measured:
 * every press is a press of its own (a relayed `PRESS_LONG` is one dim step), two senders on one
 * channel do not combine - the last telegram wins.
 *
 * Virtual channels: an output's `*_TRANSMITTER` reports `(((0 o A) o B) o C)` over the rules
 * (`LOGIC_COMBINATION`, `LOGIC_COMBINATION_2` for `LEVEL_2`) and levels of its virtual channels.
 * Measured on an HmIPW-DRS8: the output is evaluated at a level change of one of the channels, so
 * a changed rule applies only then; the transmitter reports after its `EVENT_DELAY_*`
 * (`transmitterEventDelay`, off by default). A BidCos dimmer combines its real channel and its
 * `VIRTUAL_DIMMER` channels the same way; no channel reports that output (`getOutputs` does).
 *
 * Week programs: the `NN_WP_*` entries of a `*_WEEK_PROFILE` channel set `NN_WP_LEVEL` on the
 * virtual channels whose bit is set in `NN_WP_TARGET_CHANNELS` (bit n = the device's n-th
 * virtual channel in channel order, measured), on the simulator's clock for a fixed time.
 *
 * Off by default (the `deviceLogic` option): a fixture's links would otherwise start switching
 * receivers in tests that never asked for it.
 */

/** Datapoints that are a key press, and whether the press is a long one. */
const PRESSES = {
    PRESS_SHORT: {long: false, counts: true},
    PRESS_LONG: {long: true, counts: true},
    PRESS_LONG_START: {long: true, counts: true},
    // BidCos-RF: the repeat of a held key, the same counter
    PRESS_CONT: {long: true, counts: false},
};

/** Datapoints of a sensor channel whose new value is a condition telegram to its links. */
const CONDITION_DATAPOINTS = new Set(['STATE', 'MOTION', 'PRESENCE_DETECTION_STATE']);

/** Seconds per HmIP time base. */
const TIME_BASES = {
    BASE_100_MS: 0.1,
    BASE_1_S: 1,
    BASE_5_S: 5,
    BASE_10_S: 10,
    BASE_1_M: 60,
    BASE_5_M: 300,
    BASE_10_M: 600,
    BASE_1_H: 3600,
};

/** BidCos' "not used" time (31 h); HmIP's is factor 31 of BASE_1_H, the same 31 h. */
const PERMANENT_SECONDS = 111600;

/** Datapoints of a virtual channel whose change makes the device evaluate the output again. */
const LEVEL_DATAPOINTS = new Set(['LEVEL', 'LEVEL_2', 'STATE']);

/** Seconds per EVENT_DELAY_UNIT. */
const EVENT_DELAY_UNITS = {'100MS': 0.1, S: 1, M: 60, H: 3600};

/** A level of 1.005 in ON_LEVEL is "the old level" (the description's SPECIAL OLD_LEVEL). */
const OLD_LEVEL = 1.005;

/** The jump targets, reduced to where the state machine comes to rest. */
function endState(target) {
    const name = String(target || '').replaceAll('_', '');
    if (['ONDELAY', 'RAMPON', 'ON', 'REFON'].includes(name)) {
        return 'ON';
    }
    if (['OFFDELAY', 'RAMPOFF', 'OFF', 'REFOFF'].includes(name)) {
        return 'OFF';
    }
    return undefined;
}

/**
 * Whether a condition value passes a condition table entry. The entries are the same six in the
 * same order on HmIP (`VALUE_GE_LO`, ...) and BidCos (`X GE COND_VALUE_LO`, ...).
 */
function conditionHolds(index, x, lo, hi) {
    switch (index) {
        case 0:
            return x >= lo;
        case 1:
            return x >= hi;
        case 2:
            return x < lo;
        case 3:
            return x < hi;
        case 4:
            return lo <= x && x < hi;
        case 5:
            return x < lo || x >= hi;
        default:
            return false;
    }
}

/**
 * The value a sensor sends to its links for a datapoint value: 0 for false/closed, 200 for
 * true/open, an enum spread over 0..200 (a rotary handle's CLOSED/TILTED/OPEN = 0/100/200, as
 * BidCos' HM-Sec-RHS sends them), a level 0..1 as 0..200. The simulator's model.
 */
function conditionValue(parameter, value) {
    if (typeof value === 'boolean') {
        return value ? 200 : 0;
    }
    if (typeof value !== 'number') {
        return 0;
    }
    if (parameter && parameter.TYPE === 'ENUM' && Array.isArray(parameter.VALUE_LIST)) {
        const top = parameter.VALUE_LIST.length - 1;
        return top > 0 ? Math.round((value * 200) / top) : 0;
    }
    if (parameter && parameter.TYPE === 'FLOAT' && typeof parameter.MAX === 'number' && parameter.MAX <= 1.01) {
        return Math.round(value * 200);
    }
    return Math.max(0, Math.min(255, Math.round(value)));
}

class DeviceLogic {
    constructor(sim) {
        this.sim = sim;
        /** key presses per sender channel, for the TOGGLE_*_TO_COUNTER action types */
        this.counters = new Map();
        /** the direction the last dim step of a receiver went: 'up' or 'down' */
        this.directions = new Map();
        /** the level a receiver had before a link switched it off, for ON_LEVEL "old level" */
        this.lastLevels = new Map();
        /** pending off timers of receivers (ON_TIME) */
        this.offTimers = new Map();
        /** >0 while the simulator itself writes receivers: their changes are no sensor telegrams */
        this.busy = 0;
        /** the last evaluated output per transmitter or first virtual channel: {level, level2} */
        this.outputs = new Map();
        /** delayed transmitter reports (transmitterEventDelay) */
        this.reports = new Map();
        /** off timers of week program entries with a duration */
        this.durationTimers = new Map();
    }

    /** Starts the week programs' clock: once a minute, the entries due then fire. */
    startClock() {
        if (!this.sim.ifaces.some((iface) => this.enabled(iface))) {
            return;
        }
        const tick = () => {
            const now = new Date();
            for (const iface of this.sim.ifaces) {
                if (this.enabled(iface)) {
                    this.runWeekPrograms(iface, now);
                }
            }
            arm();
        };
        const arm = () => {
            const now = Date.now();
            this.sim.timer(tick, 60000 - (now % 60000) + 50);
        };
        arm();
    }

    enabled(iface) {
        return this.sim.deviceLogicOn(iface);
    }

    /**
     * Called by HmSim.setValue after a value was stored and reported.
     * @param {string} iface
     * @param {string} address channel address
     * @param {string} datapoint
     * @param {*} value the stored value
     * @param {object} description the channel's VALUES description
     * @param {boolean} internal the device reported it (not a client's write)
     * @param {*} [previous] the value stored before
     */
    afterSetValue(iface, address, datapoint, value, description, internal, previous) {
        if (!this.enabled(iface)) {
            return;
        }
        const press = PRESSES[datapoint];
        if (press) {
            if (value) {
                this.press(iface, address, press);
            }
            return;
        }
        // the device recomputes its output only when a level really changes: writing the same level
        // again - after a rule change, say - leaves the output as it is (measured on an HmIP-DRS8)
        if (LEVEL_DATAPOINTS.has(datapoint) && previous !== value) {
            const channel = this.sim.index[iface] && this.sim.index[iface].get(address);
            if (channel && (isVirtualReceiverType(channel.TYPE) || channel.TYPE === 'DIMMER')) {
                this.evaluate(iface, address);
            }
        }
        if (internal && this.busy === 0 && CONDITION_DATAPOINTS.has(datapoint)) {
            this.condition(iface, address, conditionValue(description && description[datapoint], value));
        }
    }

    /** A key press of a sender channel: every link of it runs its SHORT_ or LONG_ profile. */
    press(iface, sender, {long, counts}) {
        const key = `${iface}/${sender}`;
        if (counts) {
            this.counters.set(key, (this.counters.get(key) || 0) + 1);
        }
        this.runLinks(iface, sender, {long, counter: this.counters.get(key) || 0});
    }

    /** activateLinkParamset: the link runs as a press of its sender. */
    activate(iface, receiver, sender, long) {
        const key = `${iface}/${sender}`;
        this.counters.set(key, (this.counters.get(key) || 0) + 1);
        this.execute(iface, receiver, sender, {long, counter: this.counters.get(key)});
    }

    /**
     * A sensor's condition telegram: every link of the sender runs its SHORT_ profile, the jump
     * taken only where the condition table of the receiver's state lets the value through.
     * @param {string} iface
     * @param {string} sender channel address
     * @param {number} value the condition value, 0..255
     */
    condition(iface, sender, value) {
        this.runLinks(iface, sender, {long: false, value});
    }

    runLinks(iface, sender, trigger) {
        const links = (this.sim.links[iface] || []).filter(
            (link) => link.SENDER === sender && link.RECEIVER !== sender,
        );
        for (const link of links) {
            this.execute(iface, link.RECEIVER, sender, trigger);
        }
        return links.length;
    }

    /**
     * Runs one link in its receiver.
     * @param {string} iface
     * @param {string} receiver
     * @param {string} sender
     * @param {{long: boolean, counter?: number, value?: number}} trigger a press, or a condition value
     */
    execute(iface, receiver, sender, trigger) {
        let link;
        let values;
        try {
            link = this.sim.storedParamset(iface, receiver, sender);
            values = this.sim.storedParamset(iface, receiver, 'VALUES');
        } catch (error) {
            this.sim.log.warn(iface, 'link', sender, '->', receiver, 'not executed:', error.message);
            return;
        }
        const prefix = trigger.long ? 'LONG_' : 'SHORT_';
        const param = (name) => named(link.description, link.values, prefix + name);
        const target = receiverKind(values.description);
        if (!target) {
            return;
        }
        const on = this.isOn(target, values.values);

        if (trigger.value !== undefined) {
            const table = link.values[`${prefix}CT_${on ? 'ON' : 'OFF'}`];
            const lo = numberOr(link.values[`${prefix}COND_VALUE_LO`], 50);
            const hi = numberOr(link.values[`${prefix}COND_VALUE_HI`], 100);
            if (typeof table === 'number' && !conditionHolds(table, trigger.value, lo, hi)) {
                return;
            }
        }

        const action = String(param('PROFILE_ACTION_TYPE') || param('ACTION_TYPE') || 'JUMP_TO_TARGET').replace(
            /^PROFILE_ACTION_TYPE_/,
            '',
        );
        const counterOdd = (trigger.counter || 0) % 2 === 1;
        const run = (state) => this.applyState(iface, receiver, target, state, param);
        const dim = (direction) => this.step(iface, receiver, target, direction, param, values.values);

        switch (action) {
            case 'INACTIVE':
                return;
            case 'JUMP':
            case 'JUMP_TO_TARGET':
                run(endState(param(`JT_${on ? 'ON' : 'OFF'}`)));
                return;
            case 'TOGGLE':
                run(on ? 'OFF' : 'ON');
                return;
            case 'TOGGLE_TO_COUNTER':
                run(counterOdd ? 'ON' : 'OFF');
                return;
            case 'TOGGLE_INV_TO_COUNTER':
            case 'TOGGLE_INVERS_TO_COUNTER':
                run(counterOdd ? 'OFF' : 'ON');
                return;
            case 'DRIVE_UP':
            case 'UPDIM':
                dim('up');
                return;
            case 'DRIVE_DOWN':
            case 'DOWNDIM':
                dim('down');
                return;
            case 'TOGGLE_DRIVE_LAST_DIR':
            case 'TOGGLEDIM':
                // measured: every press reverses the direction (a relayed PRESS_LONG zigzags)
                dim(this.directions.get(`${iface}/${receiver}`) === 'up' ? 'down' : 'up');
                return;
            case 'TOGGLE_DRIVE_COUNTER':
            case 'TOGGLEDIM_TO_COUNTER':
                dim(counterOdd ? 'up' : 'down');
                return;
            case 'TOGGLEDIM_INVERS_TO_COUNTER':
                dim(counterOdd ? 'down' : 'up');
                return;
            default:
                this.sim.log.warn(iface, 'link', sender, '->', receiver, 'action type', action, 'not simulated');
        }
    }

    isOn(target, values) {
        return target === 'switch' ? Boolean(values.STATE) : numberOr(values.LEVEL, 0) > 0;
    }

    /** Puts a receiver into the end state ON or OFF of a profile. */
    applyState(iface, receiver, target, state, param) {
        if (!state) {
            return;
        }
        const key = `${iface}/${receiver}`;
        this.sim.clearTimer(this.offTimers.get(key));
        this.offTimers.delete(key);

        if (target === 'switch') {
            this.write(iface, receiver, {STATE: state === 'ON'});
        } else {
            const set = {};
            if (state === 'ON') {
                const level = numberOr(param('ON_LEVEL'), 1);
                set.LEVEL = level >= OLD_LEVEL ? this.lastLevels.get(key) || 1 : Math.min(level, 1);
            } else {
                // the level it had before it went off is the "old level" of the next ON
                const current = this.sim.values[iface][receiver] && this.sim.values[iface][receiver].VALUES.LEVEL;
                if (typeof current === 'number' && current > 0) {
                    this.lastLevels.set(key, current);
                }
                set.LEVEL = Math.min(numberOr(param('OFF_LEVEL'), 0), 1);
            }
            // LEVEL_2 (a blind's slats): 1.01 is "unchanged"
            const level2 = param(state === 'ON' ? 'ON_LEVEL_2' : 'OFF_LEVEL_2');
            if (typeof level2 === 'number' && level2 <= 1) {
                set.LEVEL_2 = level2;
            }
            this.write(iface, receiver, set);
        }

        const seconds = state === 'ON' ? onTime(param) : undefined;
        if (seconds !== undefined) {
            this.offTimers.set(
                key,
                this.sim.timer(() => {
                    this.offTimers.delete(key);
                    this.applyState(iface, receiver, target, 'OFF', param);
                }, seconds * 1000),
            );
        }
    }

    /** One dim (or drive) step: DIM_STEP up to DIM_MAX_LEVEL or down to DIM_MIN_LEVEL; no DIM_STEP drives to the end. */
    step(iface, receiver, target, direction, param, values) {
        const key = `${iface}/${receiver}`;
        this.directions.set(key, direction);
        if (target === 'switch') {
            this.applyState(iface, receiver, target, direction === 'up' ? 'ON' : 'OFF', param);
            return;
        }
        this.sim.clearTimer(this.offTimers.get(key));
        this.offTimers.delete(key);
        const level = numberOr(values.LEVEL, 0);
        const stepSize = param('DIM_STEP');
        const max = numberOr(param('DIM_MAX_LEVEL'), 1);
        const min = numberOr(param('DIM_MIN_LEVEL'), 0);
        let next;
        if (typeof stepSize !== 'number') {
            next = direction === 'up' ? 1 : 0;
        } else if (direction === 'up') {
            next = Math.min(max, level + stepSize);
        } else {
            next = Math.max(min, level - stepSize);
        }
        this.write(iface, receiver, {LEVEL: Math.round(next * 1000) / 1000});
    }

    /* -------------------------------------------------------------- virtual channels */

    /** The channel descriptions of the device an address belongs to. */
    deviceChannels(iface, address) {
        const index = this.sim.index[iface];
        const channel = index && index.get(address);
        if (!channel) {
            return [];
        }
        const device = channel.PARENT ? index.get(channel.PARENT) : channel;
        return ((device && device.CHILDREN) || []).map((child) => index.get(child)).filter(Boolean);
    }

    /** The outputs of the device an address belongs to, with the addresses whose levels they combine. */
    outputsOf(iface, address) {
        return virtualOutputs(this.deviceChannels(iface, address)).map((output) => {
            const bidcos =
                output.channels[0].type === 'VIRTUAL_DIMMER' || output.channels[0].type.startsWith('VIRTUAL_DUAL');
            const steps = output.channels.map((channel) => channel.address);
            // a BidCos dimmer's real channel is the first of the group (eQ-3's numbering 1, 2, 3)
            return {output, bidcos, steps: bidcos && output.transmitter ? [output.transmitter, ...steps] : steps};
        });
    }

    /** One channel's rule and level for the combination; an unknown rule counts as the default OR. */
    combineStep(iface, address, rule, level) {
        let master = {};
        try {
            master = this.sim.storedParamset(iface, address, 'MASTER').values;
        } catch {
            // no MASTER description: the default rule
        }
        const values = (this.sim.values[iface][address] || {VALUES: {}}).VALUES;
        let x = values[level];
        if (level === 'LEVEL' && x === undefined && typeof values.STATE === 'boolean') {
            x = values.STATE ? 1 : 0;
        }
        x = typeof x === 'number' ? Math.min(1, Math.max(0, x)) : x === true ? 1 : 0;
        return {rule: ruleOf(master[rule]) || 'LOGIC_OR', level: x};
    }

    /**
     * Evaluates the output an address belongs to and lets its transmitter report it: what the
     * device does at a level change of one of its virtual channels.
     */
    evaluate(iface, address) {
        const found = this.outputsOf(iface, address).find(({output, bidcos}) =>
            bidcos
                ? output.channels.some((c) => c.address === address) || output.transmitter === address
                : output.channels.some((c) => c.address === address),
        );
        if (!found) {
            return;
        }
        const {output, bidcos, steps} = found;
        const level = combineLevels(steps.map((step) => this.combineStep(iface, step, 'LOGIC_COMBINATION', 'LEVEL')));
        const hasLevel2 = steps.some((step) => {
            const values = this.sim.values[iface][step];
            return values && typeof values.VALUES.LEVEL_2 === 'number';
        });
        const result = {level};
        if (hasLevel2) {
            result.level2 = combineLevels(
                steps.map((step) => this.combineStep(iface, step, 'LOGIC_COMBINATION_2', 'LEVEL_2')),
            );
        }
        const key = `${iface}/${output.transmitter || output.channels[0].address}`;
        this.outputs.set(key, result);
        if (!bidcos && output.transmitter) {
            this.report(iface, output.transmitter, result);
        }
    }

    /** The transmitter reports the output, at once or after its EVENT_DELAY (transmitterEventDelay). */
    report(iface, transmitter, {level, level2}) {
        const description = this.sim.getParamsetDescription(iface, transmitter, 'VALUES') || {};
        const set = {};
        if (description.STATE) {
            set.STATE = level > 0;
        }
        if (description.LEVEL) {
            set.LEVEL = level;
        }
        if (description.LEVEL_2 && level2 !== undefined) {
            set.LEVEL_2 = level2;
        }
        const key = `${iface}/${transmitter}`;
        this.sim.clearTimer(this.reports.get(key));
        this.reports.delete(key);
        const delay = this.sim.interfaceOption(iface, 'transmitterEventDelay')
            ? this.eventDelay(iface, transmitter)
            : 0;
        if (delay > 0) {
            this.reports.set(
                key,
                this.sim.timer(() => {
                    this.reports.delete(key);
                    this.write(iface, transmitter, set);
                }, delay * 1000),
            );
        } else {
            this.write(iface, transmitter, set);
        }
    }

    /** A transmitter's EVENT_DELAY_VALUE × EVENT_DELAY_UNIT in seconds. */
    eventDelay(iface, transmitter) {
        try {
            const {description, values} = this.sim.storedParamset(iface, transmitter, 'MASTER');
            const value = values.EVENT_DELAY_VALUE;
            const unit = EVENT_DELAY_UNITS[named(description, values, 'EVENT_DELAY_UNIT')];
            return typeof value === 'number' && unit !== undefined ? value * unit : 0;
        } catch {
            return 0;
        }
    }

    /**
     * The outputs of a device: each with its transmitter, its virtual channels with their rule and
     * level, and the output as last evaluated (`level`, `level2` for a blind's slats; `null` before
     * the first level change).
     */
    getOutputs(iface, address) {
        return this.outputsOf(iface, address).map(({output, bidcos, steps}) => {
            const key = `${iface}/${output.transmitter || output.channels[0].address}`;
            const last = this.outputs.get(key);
            return {
                ...output,
                ...(bidcos ? {combines: steps} : {}),
                channels: output.channels.map((channel) => {
                    const {rule, level} = this.combineStep(iface, channel.address, 'LOGIC_COMBINATION', 'LEVEL');
                    return {...channel, rule, level};
                }),
                level: last ? last.level : null,
                ...(last && last.level2 !== undefined ? {level2: last.level2} : {}),
            };
        });
    }

    /* -------------------------------------------------------------- week programs */

    /** The entry numbers of a week profile channel's MASTER description. */
    weekEntries(description) {
        return Object.keys(description)
            .map((name) => /^(\d+)_WP_WEEKDAY$/.exec(name))
            .filter(Boolean)
            .map((match) => Number(match[1]))
            .sort((a, b) => a - b);
    }

    /**
     * Runs one entry of a week program now, whatever its time: `NN_WP_LEVEL` (and `NN_WP_LEVEL_2`)
     * on every virtual channel `NN_WP_TARGET_CHANNELS` names; a duration short of "permanent"
     * switches them off again.
     * @returns {string[]} the channels it set
     */
    fireWeekProgramEntry(iface, address, entry) {
        const {description, values} = this.sim.storedParamset(iface, address, 'MASTER');
        const prefix = `${String(entry).padStart(2, '0')}_WP_`;
        if (!description[`${prefix}WEEKDAY`]) {
            throw new Error(`fireWeekProgramEntry: ${address} has no week program entry ${entry}`);
        }
        const param = (name) => named(description, values, prefix + name);
        const mask = numberOr(param('TARGET_CHANNELS'), 0);
        const targets = weekProgramTargets(this.deviceChannels(iface, address)).filter(
            (_, bit) => Math.floor(mask / 2 ** bit) % 2 === 1,
        );
        const level = numberOr(param('LEVEL'), 0);
        const level2 = param('LEVEL_2');
        const seconds = duration(numberOr(param('DURATION_FACTOR'), 31), param('DURATION_BASE'));
        for (const target of targets) {
            const kind = receiverKind(this.sim.getParamsetDescription(iface, target, 'VALUES'));
            const set = {};
            if (kind === 'switch') {
                set.STATE = level > 0;
            } else if (kind === 'level') {
                if (level <= 1) {
                    set.LEVEL = level;
                }
                if (typeof level2 === 'number' && level2 <= 1) {
                    set.LEVEL_2 = level2;
                }
            }
            const key = `${iface}/${target}`;
            this.sim.clearTimer(this.durationTimers.get(key));
            this.durationTimers.delete(key);
            this.write(iface, target, set);
            if (seconds !== undefined) {
                this.durationTimers.set(
                    key,
                    this.sim.timer(() => {
                        this.durationTimers.delete(key);
                        this.write(iface, target, kind === 'switch' ? {STATE: false} : {LEVEL: 0});
                    }, seconds * 1000),
                );
            }
        }
        return targets;
    }

    /**
     * Fires every week program entry of an interface that is due at a time: its weekday bit set
     * (bit 0 Sunday … bit 6 Saturday), condition FIXED, hour and minute equal (local time). The
     * astro conditions are not simulated; fireWeekProgramEntry runs them on demand.
     * @returns {Array<{address: string, entry: number}>} what fired
     */
    runWeekPrograms(iface, at) {
        const date = at instanceof Date ? at : new Date(at === undefined ? Date.now() : at);
        const fired = [];
        for (const channel of this.sim.devices[iface].devices) {
            if (!channel.PARENT || !String(channel.TYPE).endsWith('_WEEK_PROFILE')) {
                continue;
            }
            let stored;
            try {
                stored = this.sim.storedParamset(iface, channel.ADDRESS, 'MASTER');
            } catch {
                continue;
            }
            for (const entry of this.weekEntries(stored.description)) {
                const prefix = `${String(entry).padStart(2, '0')}_WP_`;
                const param = (name) => named(stored.description, stored.values, prefix + name);
                const weekdays = numberOr(param('WEEKDAY'), 0);
                const condition = param('CONDITION');
                if (
                    Math.floor(weekdays / 2 ** date.getDay()) % 2 === 1 &&
                    (condition === undefined || condition === 'FIXED') &&
                    param('FIXED_HOUR') === date.getHours() &&
                    param('FIXED_MINUTE') === date.getMinutes()
                ) {
                    this.fireWeekProgramEntry(iface, channel.ADDRESS, entry);
                    fired.push({address: channel.ADDRESS, entry});
                }
            }
        }
        return fired;
    }

    /** Writes the receiver as the device does: stored, reported, and on to the virtual channels. */
    write(iface, receiver, set) {
        this.busy++;
        try {
            for (const [name, value] of Object.entries(set)) {
                this.sim.setValue(iface, receiver, name, value, {internal: true});
            }
        } finally {
            this.busy--;
        }
    }
}

/** 'switch' for a receiver with a STATE, 'level' for one with a LEVEL, undefined for anything else. */
function receiverKind(description) {
    if (!description) {
        return undefined;
    }
    if (description.STATE && description.STATE.TYPE === 'BOOL') {
        return 'switch';
    }
    if (description.LEVEL) {
        return 'level';
    }
    return undefined;
}

/** A stored parameter by its name: an ENUM's entry name, anything else as stored. */
function named(description, values, name) {
    const value = values[name];
    const parameter = description[name];
    if (value === undefined || !parameter) {
        return undefined;
    }
    if (parameter.TYPE === 'ENUM' && Array.isArray(parameter.VALUE_LIST) && typeof value === 'number') {
        return parameter.VALUE_LIST[value];
    }
    return value;
}

function numberOr(value, fallback) {
    return typeof value === 'number' && !Number.isNaN(value) ? value : fallback;
}

/** A factor × time base in seconds, or undefined for "permanent". */
function duration(factor, base) {
    const seconds = factor * (TIME_BASES[base] === undefined ? 3600 : TIME_BASES[base]);
    return seconds >= PERMANENT_SECONDS || seconds <= 0 ? undefined : seconds;
}

/** ON_TIME in seconds, or undefined for "permanent": BidCos' ON_TIME, HmIP's ON_TIME_FACTOR × ON_TIME_BASE. */
function onTime(param) {
    const plain = param('ON_TIME');
    if (typeof plain === 'number') {
        return plain >= PERMANENT_SECONDS || plain <= 0 ? undefined : plain;
    }
    const factor = param('ON_TIME_FACTOR');
    const base = TIME_BASES[param('ON_TIME_BASE')];
    if (typeof factor !== 'number' || base === undefined) {
        return undefined;
    }
    const seconds = factor * base;
    return seconds >= PERMANENT_SECONDS || seconds <= 0 ? undefined : seconds;
}

module.exports = {DeviceLogic, TIME_BASES, PERMANENT_SECONDS, conditionValue, conditionHolds, endState};
