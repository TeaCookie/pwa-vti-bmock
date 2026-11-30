import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const assistant = require('../../assistant-ui.js');
const toolExamples = readFileSync(new URL('../tool-examples.v5.jsonl', import.meta.url), 'utf8');
const loadedTools = JSON.parse(readFileSync(new URL('../tools.v5.json', import.meta.url), 'utf8'));

test('launcher docks to the left, right, and bottom within viewport bounds', () => {
  const viewport = { width: 900, height: 700 };
  const size = 56;
  for (const dock of ['left', 'right', 'bottom']) {
    const point = assistant.getDockPosition(dock, 0.5, viewport, size);
    assert.ok(point.x >= 12 && point.x <= viewport.width - size - 12);
    assert.ok(point.y >= 12 && point.y <= viewport.height - size - 12);
    if (dock === 'left') assert.equal(point.x, 12);
    if (dock === 'right') assert.equal(point.x, viewport.width - size - 12);
    if (dock === 'bottom') assert.equal(point.y, viewport.height - size - 12);
  }
});

test('dock offsets are clamped even when persisted values are out of range', () => {
  const viewport = { width: 360, height: 640 };
  const size = 56;
  const low = assistant.getDockPosition('bottom', -10, viewport, size);
  const high = assistant.getDockPosition('bottom', 10, viewport, size);
  assert.equal(low.x, 12);
  assert.equal(high.x, viewport.width - size - 12);
});

test('panel placement flips and clamps to stay inside the viewport', () => {
  const viewport = { width: 390, height: 700 };
  const panel = { width: 366, height: 540 };
  const launcher = { x: 322, y: 632, width: 56, height: 56 };
  for (const dock of ['left', 'right', 'bottom']) {
    const point = assistant.getPanelPosition(launcher, panel, viewport, dock);
    assert.ok(point.x >= 12);
    assert.ok(point.y >= 12);
    assert.ok(point.x + panel.width <= viewport.width - 12);
    assert.ok(point.y + panel.height <= viewport.height - 12);
  }
});

test('panel placement handles a viewport smaller than its requested panel dimensions', () => {
  const point = assistant.getPanelPosition(
    { x: 2, y: 2, width: 56, height: 56 },
    { width: 400, height: 550 },
    { width: 320, height: 480 },
    'right'
  );
  assert.ok(Number.isFinite(point.x));
  assert.ok(Number.isFinite(point.y));
  assert.equal(point.x, 12);
  assert.equal(point.y, 12);
});

test('clamp handles values below, within, and above a range', () => {
  assert.equal(assistant.clamp(-1, 0, 10), 0);
  assert.equal(assistant.clamp(5, 0, 10), 5);
  assert.equal(assistant.clamp(11, 0, 10), 10);
});

test('tool examples are valid training JSONL with exactly one example per loaded tool', () => {
  const examples = assistant.parseToolExamples(toolExamples);
  assert.deepEqual(examples.map((item) => item.name), loadedTools.map((tool) => tool.name));
  assert.equal(new Set(examples.map((item) => item.name)).size, loadedTools.length);
  for (const item of examples) {
    assert.ok(item.example.query.length > 0, item.name + ' query');
    assert.deepEqual(item.example.tools, loadedTools, item.name + ' tool schema');
    assert.equal(item.example.answers.length, 1, item.name + ' has one answer');
    assert.equal(item.example.answers[0].name, item.name);
    assert.equal(typeof item.example.reasoning, 'string');
    assert.ok(item.example.reasoning.length > 10, item.name + ' reasoning');
    assert.equal(JSON.parse(item.line).answers[0].name, item.name);
  }
});

test('tool example parser rejects records that are not training examples', () => {
  assert.throws(() => assistant.parseToolExamples('not json'), SyntaxError);
  assert.throws(() => assistant.parseToolExamples(JSON.stringify({ query: 'test', answers: [] })), /training fields/);
});

test('formats tool results into concise human-readable summaries', () => {
  assert.equal(assistant.formatToolResult('get_clock_time', { result: { time: '14:32' } }),
    'Application clock: 14:32');
  assert.match(assistant.formatToolResult('get_light_status', {
    result: { blue: { left: true, right: false }, yellow: false, red: true }
  }), /Blue: left on, right off/);
  assert.match(assistant.formatToolResult('read_logs', {
    result: { column: 'blue', entries: [{ time: '14:30', left: true, right: false }], totalCount: 1 }
  }), /BLUE · 14:30 · left on, right off/);
  assert.equal(assistant.formatToolResult('read_logs', {
    result: { column: 'yellow', entries: [], totalCount: 0, returnedCount: 0, truncated: false }
  }), 'No log entries found.');
  assert.match(assistant.formatToolResult('set_log_entry', {
    result: { action: 'created', entry: { column: 'blue', time: '14:32', left: true, right: true } }
  }), /Created blue log entry at 14:32/);
  assert.match(assistant.formatToolResult('export_logs', {
    result: { format: 'csv', entryCounts: { blue: 2, yellow: 1, red: 0, total: 3 } }
  }), /CSV · 3 entries/);
});

test('creates correctly named JSON and CSV downloads and revokes temporary object URLs', () => {
  for (const format of ['json', 'csv']) {
    const calls = [];
    const root = {
      Blob: class { constructor(parts, options) { this.parts = parts; this.type = options.type; } },
      URL: {
        createObjectURL(blob) { calls.push(['create', blob.type, blob.parts[0]]); return 'blob:test'; },
        revokeObjectURL(url) { calls.push(['revoke', url]); }
      },
      setTimeout(callback) { calls.push(['schedule']); callback(); }
    };
    const anchor = {
      click() { calls.push(['click', this.download, this.href]); },
      remove() { calls.push(['remove']); }
    };
    const doc = { body: { appendChild(node) { calls.push(['append']); node.parentNode = this; } },
      createElement(tag) { assert.equal(tag, 'a'); return anchor; } };
    const filename = assistant.createExportDownload({ format, data: 'payload' }, root, doc);
    assert.equal(filename, 'indicator-lights-logs.' + format);
    assert.deepEqual(calls.map((call) => call[0]), ['create', 'append', 'click', 'remove', 'schedule', 'revoke']);
    assert.equal(calls.at(-1)[1], 'blob:test');
  }
});

test('rejects invalid export payloads without creating a download', () => {
  assert.equal(assistant.createExportDownload({ format: 'xml', data: 'x' }, {}, {}), null);
  assert.equal(assistant.createExportDownload({ format: 'json', data: 4 }, {}, {}), null);
});
