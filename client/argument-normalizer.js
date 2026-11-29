(function attachNeedleArgumentNormalizer(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.NeedleArgumentNormalizer = api;
})(typeof window !== 'undefined' ? window : globalThis, function createArgumentNormalizer() {
  'use strict';

  const TOOL_NAMES = Object.freeze([
    'get_light_status', 'get_clock_time', 'read_logs', 'get_terminal_history',
    'toggle_light', 'set_log_entry', 'delete_log_entry', 'clear_logs', 'export_logs'
  ]);
  const TOOL_SET = new Set(TOOL_NAMES);
  const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

  function cloneArguments(value) {
    if (value === undefined) return {};
    if (!isRecord(value)) return value;
    return { ...value };
  }

  function inferred(argument, value, reason, source) {
    return { argument, value, reason, ...(source ? { source } : {}) };
  }

  function needsClarification(call, originalArguments, inferredValues, reason, message) {
    return {
      status: 'needs_clarification',
      call: null,
      originalArguments,
      inferred: inferredValues,
      clarification: { reason, message, tool: call && call.name }
    };
  }

  /**
   * Normalize structured model output before the strict adapter boundary.
   * This function intentionally does not parse natural language or inspect app state.
   * The app API remains responsible for defaulting an omitted log time to its clock.
   */
  function normalizeToolCall(input) {
    // Preserve malformed call values exactly so the strict adapter can reject them.
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return {
        status: 'ready',
        call: input,
        originalArguments: {},
        inferred: [],
        clarification: null
      };
    }

    const call = input;
    const name = typeof call.name === 'string' ? call.name : null;
    const originalArguments = cloneArguments(call.arguments);
    const args = cloneArguments(call.arguments);
    const inferredValues = [];

    // Preserve unknown tools and malformed argument payloads for the adapter to reject.
    if (!TOOL_SET.has(name) || !isRecord(args)) {
      return {
        status: 'ready',
        call: { ...call, arguments: args },
        originalArguments,
        inferred: inferredValues,
        clarification: null
      };
    }

    if (name === 'set_log_entry') {
      if (!own(args, 'column')) {
        return needsClarification(call, originalArguments, inferredValues, 'log_column_missing',
          'Which log column should be recorded: blue, yellow, or red?');
      }
      if (args.column === 'blue') {
        const hasLeft = own(args, 'left');
        const hasRight = own(args, 'right');
        if (!hasLeft && !hasRight) {
          return needsClarification(call, originalArguments, inferredValues, 'blue_state_missing',
            'Which blue light state should be recorded: left, right, both, or neither?');
        }
        if (!hasLeft) {
          args.left = false;
          inferredValues.push(inferred('left', false, 'The request specified only the right blue light.'));
        }
        if (!hasRight) {
          args.right = false;
          inferredValues.push(inferred('right', false, 'The request specified only the left blue light.'));
        }
      } else if (args.column === 'yellow' && !own(args, 'on')) {
        return needsClarification(call, originalArguments, inferredValues, 'yellow_state_missing',
          'Should the yellow light be recorded as on or off?');
      } else if (args.column === 'red' && !own(args, 'transition')) {
        return needsClarification(call, originalArguments, inferredValues, 'red_transition_missing',
          'Was the red light turned on or turned off?');
      }

      if (!own(args, 'time')) {
        inferredValues.push(inferred('time', null, 'The application will use its current clock time.', 'application-clock'));
      }
    } else if (name === 'toggle_light') {
      const missing = ['light', 'state'].filter((key) => !own(args, key));
      if (missing.length) {
        return needsClarification(call, originalArguments, inferredValues, 'toggle_arguments_missing',
          'Please specify which light to change and whether it should be on or off.');
      }
    } else if (name === 'delete_log_entry') {
      const missing = ['column', 'time'].filter((key) => !own(args, key));
      if (missing.length) {
        return needsClarification(call, originalArguments, inferredValues, 'delete_target_missing',
          'Please specify the log column and exact time of the entry to delete.');
      }
    } else if (name === 'clear_logs' && !own(args, 'column')) {
      return needsClarification(call, originalArguments, inferredValues, 'clear_column_missing',
        'Which log column should be cleared: blue, yellow, or red?');
    } else if (name === 'export_logs' && !own(args, 'format')) {
      args.format = 'json';
      inferredValues.push(inferred('format', 'json', 'JSON is the default export format.'));
    }

    return {
      status: 'ready',
      call: { ...call, arguments: args },
      originalArguments,
      inferred: inferredValues,
      clarification: null
    };
  }

  return Object.freeze({ normalizeToolCall, TOOL_NAMES });
});
