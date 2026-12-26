'use strict';
/* global describe, it */
const assert = require('node:assert/strict');
const { DataController } = require('./dataController');

/**
 * Minimal adapter mock with in-memory objects and states.
 *
 * @param [states] initial states (IDs without namespace)
 */
function mockAdapter(states = {}) {
    const ns = 'opendtu.0';
    const objects = {};
    const store = {};
    for (const [id, st] of Object.entries(states)) {
        objects[`${ns}.${id}`] = { type: 'state' };
        store[`${ns}.${id}`] = { val: st.val, ts: st.ts || Date.now(), ack: true };
    }
    const full = id => (id.startsWith(`${ns}.`) ? id : `${ns}.${id}`);
    return {
        namespace: ns,
        name: 'opendtu',
        instance: 0,
        config: {},
        log: { debug() {}, info() {}, warn() {}, error() {} },
        objects,
        store,
        async extendObjectAsync(id, obj, options) {
            const old = objects[full(id)];
            const keepName = old && old.common && options && options.preserve.common.includes('name');
            objects[full(id)] = keepName ? { ...obj, common: { ...obj.common, name: old.common.name } } : obj;
        },
        async getAdapterObjectsAsync() {
            return objects;
        },
        async getStateAsync(id) {
            return store[full(id)] || null;
        },
        async setStateChangedAsync(id, val) {
            store[full(id)] = { val, ts: Date.now(), ack: true };
        },
    };
}

const total = (yieldTotal, yieldDay) => ({
    Power: { v: 0, u: 'W', d: 1 },
    YieldDay: { v: yieldDay, u: 'Wh', d: 0 },
    YieldTotal: { v: yieldTotal, u: 'kWh', d: 3 },
});

describe('DataController: totals over all inverters', () => {
    it('total.yieldtotal does not drop while not all inverters answered (OpenDTU restart / midnight)', async () => {
        const adapter = mockAdapter();
        const dc = new DataController(adapter);
        const val = id => adapter.store[`opendtu.0.total.${id}`].val;

        dc.rememberYield('A', { v: 850.971 }, { v: 1200 });
        dc.rememberYield('B', { v: 455.794 }, { v: 800 });
        dc.rememberYield('C', { v: 2928.442 }, { v: 2500 });
        await dc.processTotalData(total(4235.207, 4500));
        assert.equal(val('yieldtotal'), 4235.207);
        assert.equal(val('yieldday'), 4500);

        // OpenDTU restart: only C answered, A and B report 0, DTU total drops to C alone
        dc.rememberYield('A', { v: 0 }, { v: 0 });
        dc.rememberYield('B', { v: 0 }, { v: 0 });
        dc.rememberYield('C', { v: 2928.45 }, { v: 2510 });
        await dc.processTotalData(total(2928.45, 2510));
        assert.equal(val('yieldtotal'), 4235.215);
        assert.equal(val('yieldday'), 4510);

        // all answered again
        dc.rememberYield('A', { v: 850.98 }, { v: 1210 });
        dc.rememberYield('B', { v: 455.8 }, { v: 805 });
        await dc.processTotalData(total(4235.23, 4525));
        assert.equal(val('yieldtotal'), 4235.23);
        assert.equal(val('yieldday'), 4525);
    });

    it('total.yieldday starts again at 0 on a new day', async () => {
        const adapter = mockAdapter();
        const dc = new DataController(adapter);
        dc.rememberYield('A', { v: 100 }, { v: 1200 });
        // value from yesterday
        dc.yieldDays.set('A', { v: 1200, day: new Date(Date.now() - 86400000).toDateString() });
        dc.rememberYield('A', { v: 100 }, { v: 0 });
        await dc.processTotalData(total(100, 0));
        assert.equal(adapter.store['opendtu.0.total.yieldday'].val, 0);
    });

    it('a lower yield total of one inverter is ignored', async () => {
        const adapter = mockAdapter();
        const dc = new DataController(adapter);
        dc.rememberYield('A', { v: 500 }, undefined);
        dc.rememberYield('A', { v: 12.3 }, undefined);
        await dc.processTotalData(total(12.3, 0));
        assert.equal(adapter.store['opendtu.0.total.yieldtotal'].val, 500);
    });

    it('after an adapter start, inverters that have not answered yet are taken from their states', async () => {
        const yesterday = Date.now() - 86400000;
        const adapter = mockAdapter({
            // serial numbers are hexadecimal
            '1164a00a1b2c.yieldtotal': { val: 850.971 },
            '1164a00a1b2c.yieldday': { val: 1200 },
            '222.yieldtotal': { val: 455.794 },
            '222.yieldday': { val: 900, ts: yesterday },
            '333.yieldtotal': { val: 2900 },
            '333.dc.input_1.yieldtotal': { val: 1450 },
        });
        const dc = new DataController(adapter);
        dc.rememberYield('333', { v: 2928.442 }, { v: 2500 });
        await dc.processTotalData(total(2928.442, 2500));
        assert.equal(adapter.store['opendtu.0.total.yieldtotal'].val, 4235.207);
        // B's yield of the day is from yesterday and does not count
        assert.equal(adapter.store['opendtu.0.total.yieldday'].val, 3700);
    });
});

describe('DataController: 0 % limit', () => {
    it('hides a 0 % after a non-zero limit only for a while (OpenDTU restart), not forever (set elsewhere)', () => {
        const dc = new DataController(mockAdapter());
        const t0 = 1_000_000_000;
        dc.lastLimit.set('A', 100);
        assert.equal(dc.isZeroLimitAccepted('A', t0), false);
        assert.equal(dc.isZeroLimitAccepted('A', t0 + 9 * 60000), false);
        assert.equal(dc.isZeroLimitAccepted('A', t0 + 10 * 60000), true);
    });

    it('accepts a 0 % at once after an own 0 command, as first value and if it was already 0', () => {
        const dc = new DataController(mockAdapter());
        assert.equal(dc.isZeroLimitAccepted('A'), true);
        dc.lastLimit.set('A', 0);
        assert.equal(dc.isZeroLimitAccepted('A'), true);
        dc.lastLimit.set('B', 100);
        dc.noteLimitCommand('B', 0);
        assert.equal(dc.isZeroLimitAccepted('B'), true);
    });
});

describe('DataController: reachability', () => {
    it('unreach is always the opposite of available', async () => {
        const adapter = mockAdapter();
        const dc = new DataController(adapter);
        const val = id => adapter.store[`opendtu.0.${id}`].val;

        for (const reachable of [true, false, true]) {
            await dc.processInverterData([{ serial: '111', name: 'Roof', reachable }]);
            assert.equal(val('111.available'), reachable);
            assert.equal(val('111.unreach'), !reachable);
            await dc.processDTUData({ reachable });
            assert.equal(val('dtu.available'), reachable);
            assert.equal(val('dtu.unreach'), !reachable);
        }
    });
});

describe('DataController: option "Keep my own names"', () => {
    const inverter = { serial: '111', name: 'Roof', AC: { 0: {} }, DC: { 0: {} }, reachable: true };
    const ids = ['111', '111.dc.input_1', '111.ac.phase_1', '111.available', 'dtu'].map(id => `opendtu.0.${id}`);

    for (const protectNames of [true, false]) {
        it(`names of devices, channels and states ${protectNames ? 'stay' : 'are updated'}`, async () => {
            const adapter = mockAdapter();
            adapter.config = { protectNames };
            for (const id of ids) {
                adapter.objects[id] = { common: { name: 'My name' } };
            }
            const dc = new DataController(adapter);
            await dc.processInverterData([inverter]);
            await dc.processDTUData({ reachable: true });
            for (const id of ids) {
                assert.equal(adapter.objects[id].common.name === 'My name', protectNames, id);
            }
        });
    }
});
