'use strict';
/* global describe, it */
const assert = require('node:assert/strict');
const http = require('node:http');

/** Replaces the adapter class of js-controller: objects and states are kept in memory. */
class FakeAdapter {
    constructor(options) {
        this.name = options.name;
        this.instance = 0;
        this.namespace = `${options.name}.0`;
        this.config = {};
        this.objects = {};
        this.states = {};
        this.subscriptions = [];
        this.logs = [];
        this.log = {};
        for (const level of ['debug', 'info', 'warn', 'error']) {
            this.log[level] = msg => this.logs.push(`${level}: ${msg}`);
        }
    }

    on() {}

    async setState(id, val, ack) {
        this.states[this.fullId(id)] = { val, ack: !!ack, ts: Date.now() };
    }

    async setStateChangedAsync(id, val, ack) {
        await this.setState(id, val, ack);
    }

    async getAdapterObjectsAsync() {
        return this.objects;
    }

    async getStateAsync(id) {
        return this.states[this.fullId(id)] || null;
    }

    async getStatesAsync(pattern) {
        const regex = new RegExp(`^${this.fullId(pattern).replaceAll('.', '\\.').replaceAll('*', '.*')}$`);
        return Object.fromEntries(Object.entries(this.states).filter(([id]) => regex.test(id)));
    }

    async subscribeStatesAsync(pattern) {
        this.subscriptions.push(pattern);
    }

    async getForeignObjectAsync() {
        return null;
    }

    setTimeout(callback, ms) {
        return setTimeout(callback, ms);
    }

    clearTimeout(timer) {
        clearTimeout(timer);
    }

    setInterval(callback, ms) {
        return setInterval(callback, ms);
    }

    clearInterval(timer) {
        clearInterval(timer);
    }

    fullId(id) {
        return id.startsWith(`${this.namespace}.`) ? id : `${this.namespace}.${id}`;
    }
}

// adapter-core needs an installed js-controller
const adapterCore = require.resolve('@iobroker/adapter-core');
// @ts-expect-error only the exports are needed
require.cache[adapterCore] = { id: adapterCore, loaded: true, exports: { Adapter: FakeAdapter } };
const createAdapter = require('./main');

const CONTROL = 'opendtu.0.1164a00a1b2c.power_control';

/**
 * Adapter with an inverter that is limited to 50 % / 400 W.
 *
 * @param {() => Promise<any>} [post] replaces the request to OpenDTU
 * @returns {any} adapter instance
 */
function createWithInverter(post = async () => ({ data: { type: 'success' } })) {
    /** @type {any} */
    const adapter = createAdapter({});
    adapter.api = { post };
    adapter.pollCommandStatus = async () => {};
    adapter.states[`${CONTROL}.current_limit_relative`] = { val: 50, ack: true, ts: 1 };
    adapter.states[`${CONTROL}.current_limit_absolute`] = { val: 400, ack: true, ts: 1 };
    return adapter;
}

/**
 * Writes a command like a user does.
 *
 * @param adapter adapter instance
 * @param name name of the state below power_control
 * @param val value
 * @param ts time stamp of the state
 */
function command(adapter, name, val, ts = Date.now()) {
    const state = { val, ack: false, ts };
    adapter.states[`${CONTROL}.${name}`] = state;
    return adapter.onStateChange(`${CONTROL}.${name}`, state);
}

/**
 * @param adapter adapter instance
 * @param name name of the state below power_control
 * @returns value and ack of the state
 */
function result(adapter, name) {
    const { val, ack } = adapter.states[`${CONTROL}.${name}`];
    return { val, ack };
}

describe('Limit commands', () => {
    it('confirms an accepted limit with the value as number', async () => {
        const adapter = createWithInverter();
        await command(adapter, 'limit_nonpersistent_absolute', '300');
        assert.deepEqual(result(adapter, 'limit_nonpersistent_absolute'), { val: 300, ack: true });
    });

    it('shows the current limit again after an invalid, rejected or failed command', async () => {
        const adapter = createWithInverter(async () => ({ data: { type: 'warning', message: 'Limit too high' } }));
        await command(adapter, 'limit_nonpersistent_absolute', 'abc');
        assert.deepEqual(result(adapter, 'limit_nonpersistent_absolute'), { val: 400, ack: true });
        await command(adapter, 'limit_persistent_relative', 150);
        assert.deepEqual(result(adapter, 'limit_persistent_relative'), { val: 50, ack: true });
        await command(adapter, 'limit_persistent_absolute', 3000);
        assert.deepEqual(result(adapter, 'limit_persistent_absolute'), { val: 400, ack: true });

        adapter.api.post = async () => {
            throw new Error('timeout of 10000ms exceeded');
        };
        await command(adapter, 'limit_nonpersistent_relative', 30);
        assert.deepEqual(result(adapter, 'limit_nonpersistent_relative'), { val: 50, ack: true });
    });

    it('uses null if the current limit is not known', async () => {
        const adapter = createWithInverter();
        adapter.states[`${CONTROL}.current_limit_absolute`].val = -1;
        await command(adapter, 'limit_nonpersistent_absolute', -5);
        assert.deepEqual(result(adapter, 'limit_nonpersistent_absolute'), { val: null, ack: true });
    });

    it('a late failure does not overwrite a newer command', async () => {
        const answers = [];
        const adapter = createWithInverter(() => new Promise((resolve, reject) => answers.push({ resolve, reject })));
        const first = command(adapter, 'limit_nonpersistent_absolute', 300, 1000);
        const second = command(adapter, 'limit_nonpersistent_absolute', 200, 2000);

        answers[0].reject(new Error('timeout'));
        await first;
        assert.deepEqual(result(adapter, 'limit_nonpersistent_absolute'), { val: 200, ack: false });
        answers[1].resolve({ data: { type: 'success' } });
        await second;
        assert.deepEqual(result(adapter, 'limit_nonpersistent_absolute'), { val: 200, ack: true });
    });

    it('does not send limits from before the start, but confirms them', async () => {
        let requests = 0;
        const adapter = createWithInverter(async () => {
            requests++;
            return {};
        });
        adapter.states[`${CONTROL}.limit_nonpersistent_absolute`] = { val: 55, ack: false, ts: 1 };
        adapter.states[`${CONTROL}.limit_persistent_absolute`] = { val: 600, ack: true, ts: 1 };
        adapter.states[`${CONTROL}.limit_set_status`] = { val: 'Ok', ack: false, ts: 1 };
        await adapter.rejectOldLimits();
        assert.deepEqual(result(adapter, 'limit_nonpersistent_absolute'), { val: 400, ack: true });
        assert.deepEqual(result(adapter, 'limit_persistent_absolute'), { val: 600, ack: true });
        assert.deepEqual(result(adapter, 'limit_set_status'), { val: 'Ok', ack: false });
        assert.equal(requests, 0);
    });
});

describe('Connection to OpenDTU', () => {
    it('marks everything as not reachable when it is lost and reads the OpenDTU again when it is back', async () => {
        /** @type {any} */
        const adapter = createAdapter({});
        let reads = 0;
        adapter.getDTUData = async () => {
            reads++;
        };
        for (const id of ['dtu.available', 'dtu.unreach', '111.available', '111.unreach', '111.name']) {
            adapter.objects[`opendtu.0.${id}`] = { type: 'state' };
        }

        // first connection: onReady reads the OpenDTU itself
        await adapter.onConnectionChange(true);
        assert.equal(reads, 0);

        adapter.dtuPollTimer = {};
        await adapter.onConnectionChange(false);
        const values = Object.fromEntries(Object.entries(adapter.states).map(([id, state]) => [id, state.val]));
        assert.deepEqual(values, {
            'opendtu.0.info.connection': false,
            'opendtu.0.dtu.available': false,
            'opendtu.0.111.available': false,
            'opendtu.0.dtu.unreach': true,
            'opendtu.0.111.unreach': true,
        });
        assert.equal(reads, 0);
        await adapter.onConnectionChange(true);
        assert.equal(reads, 1);
    });
});

describe('Start and stop', () => {
    it('settles old limits, accepts an address with port and leaves nothing running if stopped too early', async () => {
        const waiting = [];
        /** @type {(value?: any) => void} */
        let bothRequested = () => {};
        const requested = new Promise(resolve => (bothRequested = resolve));
        const server = http.createServer((req, res) => {
            if (req.url === '/livedata') {
                res.writeHead(404).end();
                return;
            }
            waiting.push(res);
            if (waiting.length === 2) {
                bothRequested();
            }
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)));
        const address = /** @type {import('node:net').AddressInfo} */ (server.address());

        /** @type {any} */
        const adapter = createAdapter({});
        adapter.config = { webUIServer: `http://127.0.0.1:${address.port}/`, webUIPort: 80, webUIScheme: 'http' };
        adapter.states[`${CONTROL}.limit_nonpersistent_absolute`] = { val: 55, ack: false, ts: 1 };
        const ready = adapter.onReady();
        // network and system status: the port of the address was used
        await requested;
        assert.deepEqual(adapter.subscriptions, ['*.power_control.*']);
        // left over from the last run, the current limit is not known yet
        assert.deepEqual(result(adapter, 'limit_nonpersistent_absolute'), { val: null, ack: true });

        await new Promise(resolve => adapter.onUnload(resolve));
        waiting.forEach(res => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}'));
        await ready;
        assert.equal(adapter.yieldTotalJob, null);
        assert.equal(adapter.dtuPollTimer, null);
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });
});
