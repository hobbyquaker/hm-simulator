'use strict';

/**
 * What the devices do on their own once the interface process has told them: direct links.
 *
 * When a sender channel fires - a key press, a virtual key pressed over RPC, a contact or input
 * reporting a new state - every link with that sender runs in its receiver, by the receiver's
 * LINK paramset for the sender: the profile action type, the jump table reduced to its end state
 * (`*_JT_*`: the delays and ramps are skipped), `ON_LEVEL`/`OFF_LEVEL`, the condition table
 * (`CT_*` against `COND_VALUE_LO/HI`) for a sensor's value, `ON_TIME` as an off timer. Measured:
 * every press is a press of its own (a relayed `PRESS_LONG` is one dim step), two senders on one
 * channel do not combine - the last telegram wins.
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
     */
    afterSetValue(iface, address, datapoint, value, description, internal) {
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
