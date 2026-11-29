import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { normalizeToolCall, TOOL_NAMES } = require('../../client/argument-normalizer.js');
const { validateArguments } = require('../../adapter/validation.js');

test('normalizes all nine supported tools without changing their names', () => {
  const calls = [
    ['get_light_status', {}], ['get_clock_time', {}], ['read_logs', {}],
    ['get_terminal_history', {}], ['toggle_light', { light: 'red', state: true }],
    ['set_log_entry', { column: 'yellow', on: true }], ['delete_log_entry', { column: 'blue', time: '10:00' }],
    ['clear_logs', { column: 'red' }], ['export_logs', { format: 'csv' }]
  ];
  assert.deepEqual(TOOL_NAMES.length, 9);
  for (const [name, args] of calls) {
    const result = normalizeToolCall({ name, arguments: args });
    assert.equal(result.status, 'ready', name);
    assert.equal(result.call.name, name);
  }
});

test('fills the missing blue side for left, right, and explicit false states', () => {
  const left = normalizeToolCall({ name: 'set_log_entry', arguments: { column: 'blue', left: true } });
  assert.deepEqual(left.call.arguments, { column: 'blue', left: true, right: false });
  assert.equal(left.inferred[0].argument, 'right');

  const right = normalizeToolCall({ name: 'set_log_entry', arguments: { column: 'blue', right: true } });
  assert.deepEqual(right.call.arguments, { column: 'blue', right: true, left: false });

  const explicitFalse = normalizeToolCall({ name: 'set_log_entry', arguments: { column: 'blue', left: false, right: true } });
  assert.deepEqual(explicitFalse.call.arguments, { column: 'blue', left: false, right: true });
  assert.equal(explicitFalse.inferred.some((item) => item.argument === 'left' || item.argument === 'right'), false);

  const both = normalizeToolCall({ name: 'set_log_entry', arguments: { column: 'blue', left: true, right: true } });
  const neither = normalizeToolCall({ name: 'set_log_entry', arguments: { column: 'blue', left: false, right: false } });
  assert.deepEqual([both.call.arguments.left, both.call.arguments.right], [true, true]);
  assert.deepEqual([neither.call.arguments.left, neither.call.arguments.right], [false, false]);
});

test('asks for clarification when the log column is missing', () => {
  const result = normalizeToolCall({ name: 'set_log_entry', arguments: { left: true } });
  assert.equal(result.status, 'needs_clarification');
  assert.equal(result.clarification.reason, 'log_column_missing');
});

test('asks for clarification when no blue state was supplied', () => {
  const result = normalizeToolCall({ name: 'set_log_entry', arguments: { column: 'blue' } });
  assert.equal(result.status, 'needs_clarification');
  assert.equal(result.clarification.reason, 'blue_state_missing');
  assert.equal(result.call, null);
});

test('requires explicit yellow and red states', () => {
  for (const [column, reason] of [['yellow', 'yellow_state_missing'], ['red', 'red_transition_missing']]) {
    const result = normalizeToolCall({ name: 'set_log_entry', arguments: { column } });
    assert.equal(result.status, 'needs_clarification');
    assert.equal(result.clarification.reason, reason);
  }
  const yellow = normalizeToolCall({ name: 'set_log_entry', arguments: { column: 'yellow', on: false } });
  const red = normalizeToolCall({ name: 'set_log_entry', arguments: { column: 'red', transition: 'off-to-on' } });
  assert.equal(yellow.status, 'ready');
  assert.equal(red.status, 'ready');
});

test('leaves omitted log time to the application clock and records that default', () => {
  const result = normalizeToolCall({ name: 'set_log_entry', arguments: { column: 'blue', left: true } });
  assert.equal(Object.hasOwn(result.call.arguments, 'time'), false);
  assert.deepEqual(result.inferred.find((item) => item.argument === 'time'), {
    argument: 'time', value: null,
    reason: 'The application will use its current clock time.',
    source: 'application-clock'
  });
  const explicit = normalizeToolCall({ name: 'set_log_entry', arguments: {
    column: 'blue', left: true, right: false, time: '08:15'
  } });
  assert.equal(explicit.call.arguments.time, '08:15');
  assert.equal(explicit.inferred.some((item) => item.argument === 'time'), false);
});

test('does not invent toggle targets or states', () => {
  const missing = normalizeToolCall({ name: 'toggle_light', arguments: { light: 'red' } });
  assert.equal(missing.status, 'needs_clarification');
  assert.equal(missing.clarification.reason, 'toggle_arguments_missing');
  const valid = normalizeToolCall({ name: 'toggle_light', arguments: { light: 'red', state: false } });
  assert.deepEqual(valid.call.arguments, { light: 'red', state: false });
});

test('requires explicit destructive targets', () => {
  const deletion = normalizeToolCall({ name: 'delete_log_entry', arguments: { column: 'blue' } });
  assert.equal(deletion.status, 'needs_clarification');
  assert.equal(deletion.clarification.reason, 'delete_target_missing');
  const clearing = normalizeToolCall({ name: 'clear_logs', arguments: {} });
  assert.equal(clearing.status, 'needs_clarification');
  assert.equal(clearing.clarification.reason, 'clear_column_missing');
});

test('defaults exports to JSON and preserves explicit CSV', () => {
  const defaultExport = normalizeToolCall({ name: 'export_logs', arguments: {} });
  assert.deepEqual(defaultExport.call.arguments, { format: 'json' });
  assert.deepEqual(defaultExport.inferred[0], {
    argument: 'format', value: 'json', reason: 'JSON is the default export format.'
  });
  const csv = normalizeToolCall({ name: 'export_logs', arguments: { format: 'csv' } });
  assert.deepEqual(csv.call.arguments, { format: 'csv' });
  assert.equal(csv.inferred.length, 0);
});

test('keeps no-argument tools and read-all logs intact', () => {
  for (const name of ['get_light_status', 'get_clock_time', 'get_terminal_history', 'read_logs']) {
    const result = normalizeToolCall({ name, arguments: {} });
    assert.deepEqual(result.call.arguments, {});
  }
});

test('unknown tools and unsupported arguments are passed to strict validation unchanged', () => {
  const unknown = normalizeToolCall({ name: 'not_a_tool', arguments: { anything: true } });
  assert.equal(unknown.status, 'ready');
  assert.equal(unknown.call.name, 'not_a_tool');

  const unsupported = normalizeToolCall({ name: 'export_logs', arguments: { format: 'json', extra: true } });
  assert.deepEqual(unsupported.call.arguments, { format: 'json', extra: true });
  assert.throws(() => validateArguments('export_logs', unsupported.call.arguments));
  assert.throws(() => validateArguments('not_a_tool', {}));
});

test('preserves original model arguments without mutating them', () => {
  const original = { column: 'blue', left: true };
  const result = normalizeToolCall({ name: 'set_log_entry', arguments: original });
  assert.deepEqual(original, { column: 'blue', left: true });
  assert.deepEqual(result.originalArguments, { column: 'blue', left: true });
  assert.deepEqual(result.call.arguments, { column: 'blue', left: true, right: false });
});
