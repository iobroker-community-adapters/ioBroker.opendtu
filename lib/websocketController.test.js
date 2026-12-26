'use strict';
/* global describe, it */
const assert = require('node:assert/strict');
const { WebsocketController } = require('./websocketController');

describe('WebsocketController', () => {
    it('logs an address that is no valid URL only once, not at every retry', () => {
        const logs = [];
        const adapter = {
            config: { webUIServer: 'my opendtu', webUIPort: 80, webUIScheme: 'http' },
            log: { warn: () => logs.push('warn'), error: () => logs.push('error'), debug() {} },
            setTimeout: () => null,
            clearTimeout() {},
        };
        const controller = new WebsocketController(adapter, {});
        controller.connect();
        controller.connect();
        controller.connect();
        assert.deepEqual(logs, ['warn']);
    });
});
