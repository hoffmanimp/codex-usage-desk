'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { view } = require('../public/reset-credits');

test('a missing quota count and an available count of zero are distinct', () => {
  const updatedAt = Date.now();
  assert.equal(view({count:0,updatedAt}).value,'0 次');
  assert.equal(view({count:null,updatedAt}).value,'—');
});
