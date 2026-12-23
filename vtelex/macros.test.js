// Run: node --test vtelex/macros.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_MACROS, parseMacros, ignoredShortcuts, expand } = require('./macros.js');

test('parseMacros skips comments, blanks and malformed lines', () => {
    const m = parseMacros('# note\n\n Ko = không \nbad line\ntwo words = x\n= x\nk =\nvd = ví dụ = eg\n');
    assert.deepEqual([...m], [['ko', 'không'], ['vd', 'ví dụ = eg']]);
});

test('expand follows the typed case', () => {
    const m = parseMacros('ko = không\nj = gì\nnma = nhưng mà');
    assert.equal(expand(m, 'ko'), 'không');
    assert.equal(expand(m, 'Ko'), 'Không');
    assert.equal(expand(m, 'KO'), 'KHÔNG');
    assert.equal(expand(m, 'J'), 'Gì');
    assert.equal(expand(m, 'Nma'), 'Nhưng mà');
    assert.equal(expand(m, 'kok'), null);
});

test('defaults parse', () => {
    const m = parseMacros(DEFAULT_MACROS);
    assert.equal(m.get('ko'), 'không');
    assert.equal(m.get('đc'), 'được');
});

test('parseMacros leaves out shortcuts that are not all letters', () => {
    const m = parseMacros('k8 = a\nc++ = b\nh2o = c\ntwo words = d\nko = không\nđc = được');
    assert.deepEqual([...m], [['ko', 'không'], ['đc', 'được']]);
});

test('ignoredShortcuts lists the non-letter shortcuts once, lowercased', () => {
    const text = '# comment\n\nK8 = a\nno equals sign\nc++ = b\nx9 =\nh2o = c\nk8 = again\ntwo words = d\nko = không\n';
    assert.deepEqual(ignoredShortcuts(text), ['k8', 'c++', 'h2o', 'two words']);
});

test('ignoredShortcuts is empty for the defaults', () => {
    assert.deepEqual(ignoredShortcuts(DEFAULT_MACROS), []);
});
