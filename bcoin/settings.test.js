// Run: node --test bcoin/settings.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_SETTINGS, isLoopbackUrl, invalidNumber } = require('./settings.js');

test('loopback URLs accepted', () => {
    for (const url of ['http://127.0.0.1:8012', 'http://localhost:8012', 'http://localhost', 'http://127.0.0.1/']) {
        assert.equal(isLoopbackUrl(url), true, url);
    }
});

test('other URLs refused', () => {
    for (const url of ['https://127.0.0.1:8012', 'http://localhost.evil.com', 'http://127.0.0.1@evil.com',
                       'http://127.0.0.1.evil.com', 'http://localhost:8012/path', 'http://0.0.0.0:8012',
                       'http://192.168.1.2:8012', '']) {
        assert.equal(isLoopbackUrl(url), false, url);
    }
});

test('numbers at and inside the limits pass', () => {
    assert.equal(invalidNumber({ nPredict: '128', tMaxPredictMs: '250' }), null);
    assert.equal(invalidNumber({ nPredict: '1', tMaxPredictMs: '0' }), null);
    assert.equal(invalidNumber({ nPredict: '1024', tMaxPredictMs: '10000' }), null);
});

test('an invalid max tokens is named with its range', () => {
    for (const value of ['', '0', '1025', '1.5', 'abc']) {
        const bad = invalidNumber({ nPredict: value, tMaxPredictMs: '250' });
        assert.equal(bad.field, 'nPredict', value);
        assert.equal(bad.min, 1, value);
        assert.equal(bad.max, 1024, value);
    }
});

test('an invalid stop delay is named with its range', () => {
    for (const value of ['', '-1', '10001']) {
        const bad = invalidNumber({ nPredict: '128', tMaxPredictMs: value });
        assert.equal(bad.field, 'tMaxPredictMs', value);
        assert.equal(bad.min, 0, value);
        assert.equal(bad.max, 10000, value);
    }
});

test('default settings pass both checks', () => {
    assert.equal(isLoopbackUrl(DEFAULT_SETTINGS.url), true);
    assert.equal(invalidNumber(DEFAULT_SETTINGS), null);
});
