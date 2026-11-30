import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createAssistantController, formatProgress, MODEL_MANIFEST, TOOL_SCHEMA } = require('../../assistant-controller.js');

class FakeRoot extends EventTarget {
  constructor() {
    super();
    this.location = { href: 'https://example.test/app/' };
    this.CustomEvent = class extends Event {
      constructor(type, options = {}) {
        super(type);
        this.detail = options.detail;
      }
    };
    this.events = [];
    this.addEventListener = this.addEventListener.bind(this);
    const dispatch = this.dispatchEvent.bind(this);
    this.dispatchEvent = (event) => {
      if (event.type.startsWith('needle:assistant-')) this.events.push(event);
      return dispatch(event);
    };
  }
  emit(type, detail) { this.dispatchEvent(new this.CustomEvent(type, { detail })); }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('uses the fine-tuned manifest and reconciled v5 tool schema explicitly', async () => {
  const root = new FakeRoot();
  let options;
  class Client {
    constructor(value) { options = value; this.worker = null; }
    init() { this.worker = {}; return Promise.resolve({ type: 'ready' }); }
    complete() { return Promise.resolve({ raw: '{"calls":[]}' }); }
    terminate() {}
  }
  const controller = createAssistantController({ root, Client });
  await controller.initialize();
  assert.equal(options.manifestUrl, new URL(MODEL_MANIFEST, root.location.href).href);
  assert.equal(options.toolsUrl, new URL(TOOL_SCHEMA, root.location.href).href);
  controller.dispose();
});

test('lazy initialization occurs only after the first submit and is shared by rapid submissions', async () => {
  const root = new FakeRoot();
  const init = deferred();
  let initCalls = 0;
  let completeCalls = 0;
  class Client {
    constructor() { this.worker = null; }
    init() { initCalls++; this.worker = {}; return init.promise; }
    async complete(text) { completeCalls++; return { raw: 'raw:' + text }; }
    terminate() {}
  }
  const controller = createAssistantController({ root, Client });
  assert.equal(initCalls, 0);
  root.emit('needle:assistant-submit', { text: 'first' });
  root.emit('needle:assistant-submit', { text: 'second' });
  await Promise.resolve();
  assert.equal(initCalls, 1);
  assert.equal(completeCalls, 0);
  init.resolve({ type: 'ready' });
  await controller.getQueue();
  assert.equal(completeCalls, 2);
  controller.dispose();
});

test('completion raw output is emitted unchanged and is not rewritten from parsed calls', async () => {
  const root = new FakeRoot();
  const raw = '  { "calls" : [], "confidence" : 0.91 }\n';
  class Client {
    constructor() { this.worker = null; }
    init() { this.worker = {}; return Promise.resolve({ type: 'ready' }); }
    complete() { return Promise.resolve({ raw, calls: [] }); }
    terminate() {}
  }
  const controller = createAssistantController({ root, Client });
  root.emit('needle:assistant-submit', { text: 'hello' });
  await controller.getQueue();
  const completion = root.events.find((event) => event.type === 'needle:assistant-completion');
  const response = root.events.find((event) => event.type === 'needle:assistant-response');
  assert.equal(completion.detail.raw, raw);
  assert.equal(response.detail.text, raw);
  controller.dispose();
});

test('progress is surfaced with byte percentage and stage', () => {
  assert.equal(formatProgress({ stage: 'model-download', loaded: 50, total: 100 }), 'Downloading fine-tuned model · 50%');
  assert.equal(formatProgress({ stage: 'runtime' }), 'Loading inference runtime');
});

test('failed initialization can be retried on the next submission', async () => {
  const root = new FakeRoot();
  let attempts = 0;
  class Client {
    constructor() { this.worker = null; }
    init() {
      attempts++;
      if (attempts === 1) return Promise.reject(Object.assign(new Error('network unavailable'), { code: 'asset-fetch' }));
      this.worker = {};
      return Promise.resolve({ type: 'ready' });
    }
    complete() { return Promise.resolve({ raw: 'ok' }); }
    terminate() {}
  }
  const controller = createAssistantController({ root, Client });
  root.emit('needle:assistant-submit', { text: 'first' });
  await controller.getQueue();
  root.emit('needle:assistant-submit', { text: 'retry' });
  await controller.getQueue();
  assert.equal(attempts, 2);
  assert.ok(root.events.some((event) => event.type === 'needle:assistant-error'));
  controller.dispose();
});


test('normalizes model tool calls before adapter dispatch and emits inference metadata', async () => {
  const root = new FakeRoot();
  const dispatched = [];
  class Client {
    constructor() { this.worker = null; }
    init() { this.worker = {}; return Promise.resolve({ type: 'ready' }); }
    complete() { return Promise.resolve({ raw: 'record blue left', calls: [
      { name: 'set_log_entry', arguments: { column: 'blue', left: true } }
    ] }); }
    terminate() {}
  }
  const adapter = { async executeCalls(calls) {
    dispatched.push(...calls);
    return [{ success: true, tool: calls[0].name, result: { action: 'created' } }];
  } };
  const controller = createAssistantController({ root, Client, adapter });
  root.emit('needle:assistant-submit', { text: 'record blue left' });
  await controller.getQueue();
  assert.deepEqual(dispatched[0].arguments, { column: 'blue', left: true, right: false });
  const result = root.events.find((event) => event.type === 'needle:assistant-tool-result');
  assert.equal(result.detail.normalization.inferred[0].argument, 'right');
  controller.dispose();
});

test('does not dispatch ambiguous yellow/red entries and emits clarification state', async () => {
  const root = new FakeRoot();
  const dispatched = [];
  class Client {
    constructor() { this.worker = null; }
    init() { this.worker = {}; return Promise.resolve({ type: 'ready' }); }
    complete() { return Promise.resolve({ raw: 'record yellow', calls: [
      { name: 'set_log_entry', arguments: { column: 'yellow' } }
    ] }); }
    terminate() {}
  }
  const adapter = { async executeCalls(calls) { dispatched.push(...calls); return []; } };
  const controller = createAssistantController({ root, Client, adapter });
  root.emit('needle:assistant-submit', { text: 'record yellow' });
  await controller.getQueue();
  assert.equal(dispatched.length, 0);
  const result = root.events.find((event) => event.type === 'needle:assistant-tool-result');
  assert.equal(result.detail.state, 'needs_clarification');
  assert.equal(result.detail.result.error.code, 'clarification_required');
  const summary = root.events.find((event) => event.type === 'needle:assistant-tool-summary');
  assert.equal(summary.detail.needsClarification, 1);
  controller.dispose();
});


test('re-reads light state at the dispatch boundary before completing a toggle', async () => {
  const root = new FakeRoot();
  const states = [false, true];
  root.IndicatorLights = {
    getLightStatus() {
      const red = states.length > 1 ? states.shift() : states[0];
      return { blue: { left: false, right: false }, yellow: false, red };
    }
  };
  let dispatched;
  class Client {
    constructor() { this.worker = null; }
    init() { this.worker = {}; return Promise.resolve({ type: 'ready' }); }
    complete() { return Promise.resolve({ raw: 'toggle red', calls: [
      { name: 'toggle_light', arguments: { light: 'red', state: true } }
    ] }); }
    terminate() {}
  }
  const adapter = { async executeCalls(calls) {
    dispatched = calls[0];
    return [{ success: true, tool: 'toggle_light', result: { currentState: calls[0].arguments.state } }];
  } };
  const controller = createAssistantController({ root, Client, adapter });
  root.emit('needle:assistant-submit', { text: 'toggle the red light' });
  await controller.getQueue();
  assert.equal(dispatched.arguments.state, false);
  const event = root.events.find((item) => item.type === 'needle:assistant-tool-result');
  assert.equal(event.detail.normalization.toggleResolution.observedState, true);
  assert.equal(event.detail.normalization.inferred.find((item) => item.argument === 'state').value, false);
  controller.dispose();
});

test('pauses latest-entry deletion when the resolved target changes before dispatch', async () => {
  const root = new FakeRoot();
  const original = { id: 'blue-1', time: '09:30', left: true, right: false };
  const replacement = { id: 'blue-2', time: '09:30', left: false, right: true };
  let reads = 0;
  root.IndicatorLights = {
    readLogs() { reads++; return reads === 1 ? [original] : [replacement]; }
  };
  let invoked = false;
  class Client {
    constructor() { this.worker = null; }
    init() { this.worker = {}; return Promise.resolve({ type: 'ready' }); }
    complete() { return Promise.resolve({ raw: 'delete latest blue', calls: [
      { name: 'delete_log_entry', arguments: {} }
    ] }); }
    terminate() {}
  }
  const adapter = { async executeCalls() { invoked = true; return []; } };
  const controller = createAssistantController({ root, Client, adapter });
  root.emit('needle:assistant-submit', { text: 'delete the latest blue entry' });
  await controller.getQueue();
  assert.equal(invoked, false);
  const event = root.events.find((item) => item.type === 'needle:assistant-tool-result');
  assert.equal(event.detail.state, 'needs_clarification');
  assert.equal(event.detail.normalization.clarification.reason, 'latest_delete_target_stale');
  controller.dispose();
});

test('filters multi-column log reads without mutating the adapter result', async () => {
  const root = new FakeRoot();
  const adapterResult = {
    columns: { blue: [{ id: 'b' }], yellow: [{ id: 'y' }], red: [{ id: 'r' }] },
    totalCount: 3, returnedCount: 3, truncated: false
  };
  class Client {
    constructor() { this.worker = null; }
    init() { this.worker = {}; return Promise.resolve({ type: 'ready' }); }
    complete() { return Promise.resolve({ raw: 'show blue and red logs', calls: [
      { name: 'read_logs', arguments: {} }
    ] }); }
    terminate() {}
  }
  const adapter = { async executeCalls() {
    return [{ success: true, tool: 'read_logs', result: adapterResult }];
  } };
  const controller = createAssistantController({ root, Client, adapter });
  root.emit('needle:assistant-submit', { text: 'show blue and red logs' });
  await controller.getQueue();
  const event = root.events.find((item) => item.type === 'needle:assistant-tool-result');
  assert.deepEqual(Object.keys(event.detail.result.result.columns), ['blue', 'red']);
  assert.deepEqual(Object.keys(adapterResult.columns), ['blue', 'yellow', 'red']);
  controller.dispose();
});


test('executes normalized multi-call requests in order and preserves partial-success outcomes', async () => {
  const root = new FakeRoot();
  const order = [];
  class Client {
    constructor() { this.worker = null; }
    init() { this.worker = {}; return Promise.resolve({ type: 'ready' }); }
    complete() { return Promise.resolve({ raw: 'read then check clock', calls: [
      { name: 'read_logs', arguments: { column: 'blue' } },
      { name: 'get_clock_time', arguments: {} }
    ] }); }
    terminate() {}
  }
  const adapter = { async executeCalls(calls) {
    const call = calls[0];
    order.push(call.name);
    if (call.name === 'read_logs') {
      return [{ success: false, tool: call.name, error: { code: 'read_failed', message: 'Read failed' } }];
    }
    return [{ success: true, tool: call.name, result: { time: '09:30' } }];
  } };
  const controller = createAssistantController({ root, Client, adapter });
  root.emit('needle:assistant-submit', { text: 'read logs then get clock time' });
  await controller.getQueue();
  assert.deepEqual(order, ['read_logs', 'get_clock_time']);
  const outcomes = root.events.filter((event) => event.type === 'needle:assistant-tool-result');
  assert.deepEqual(outcomes.map((event) => event.detail.state), ['failed', 'succeeded']);
  const summary = root.events.find((event) => event.type === 'needle:assistant-tool-summary');
  assert.deepEqual(summary.detail, { total: 2, succeeded: 1, failed: 1, needsClarification: 0 });
  controller.dispose();
});

test('confirmation failure interrupts later normalized calls without retrying or dispatching them', async () => {
  const root = new FakeRoot();
  const dispatched = [];
  class Client {
    constructor() { this.worker = null; }
    init() { this.worker = {}; return Promise.resolve({ type: 'ready' }); }
    complete() { return Promise.resolve({ raw: 'delete then read', calls: [
      { name: 'delete_log_entry', arguments: { column: 'blue', time: '09:00' } },
      { name: 'get_clock_time', arguments: {} }
    ] }); }
    terminate() {}
  }
  const adapter = { async executeCalls(calls) {
    dispatched.push(calls[0].name);
    return [{ success: false, tool: calls[0].name,
      error: { code: 'confirmation_cancelled', message: 'Cancelled' } }];
  } };
  const controller = createAssistantController({ root, Client, adapter });
  root.emit('needle:assistant-submit', { text: 'delete the blue entry then read the clock' });
  await controller.getQueue();
  assert.deepEqual(dispatched, ['delete_log_entry']);
  const summary = root.events.find((event) => event.type === 'needle:assistant-tool-summary');
  assert.equal(summary.detail.interrupted, true);
  assert.equal(summary.detail.skipped, 1);
  controller.dispose();
});
