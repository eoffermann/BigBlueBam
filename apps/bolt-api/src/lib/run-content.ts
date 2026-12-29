/**
 * Leaving the content out of an automation run.
 *
 * A run (bolt_executions row and its bolt_execution_steps) can hold content
 * from the event that triggered it: a copy of the event payload
 * (trigger_event), the values each condition read from it (condition_log and
 * evaluation_trace `actual`), and each step's resolved parameters and tool
 * response. Only the people canSeeRunContent allows may see that content.
 * Everyone else who may see the run (org admins and SuperUsers) gets the
 * shapes below: which event it was, which conditions passed or failed and
 * what they expected, and each step's tool, status, error and timing.
 *
 * This is the one place that builds those shapes. Every read path that
 * returns a run (execution.service.ts, event-trace.service.ts) uses it.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The trigger event with its payload left out. Keeps the event id, source
 * and type that ingest stamps on every stored event. Matches the shape
 * ingest stores for skipped runs.
 */
export function omitTriggerEventPayload(triggerEvent: unknown): unknown {
  if (!isRecord(triggerEvent)) return triggerEvent ?? null;
  return {
    _event_id: triggerEvent._event_id ?? null,
    _source: triggerEvent._source ?? null,
    _event_type: triggerEvent._event_type ?? null,
    _payload_omitted: true,
  };
}

/** A condition_log with each value read from the event left out. */
export function omitConditionLogValues(conditionLog: unknown): unknown {
  if (!Array.isArray(conditionLog)) return conditionLog ?? null;
  return conditionLog.map((entry) =>
    isRecord(entry) ? { ...entry, actual: null, actual_omitted: true } : entry,
  );
}

/** An evaluation_trace with each condition's value read from the event left out. */
export function omitEvaluationTraceValues(trace: unknown): unknown {
  if (!Array.isArray(trace)) return trace ?? null;
  return trace.map((rule) => {
    if (!isRecord(rule) || !Array.isArray(rule.conditions)) return rule;
    return {
      ...rule,
      conditions: rule.conditions.map((c) => (isRecord(c) ? { ...c, actual: null } : c)),
    };
  });
}

export interface RunContentFields {
  trigger_event: unknown;
  condition_log: unknown;
  evaluation_trace: unknown;
}

/**
 * An execution row as shown to someone who may see the run but not its
 * content. `content_hidden` tells clients why the payload is missing.
 */
export function withRunContentHidden<T extends RunContentFields>(execution: T): T & { content_hidden: true } {
  return {
    ...execution,
    trigger_event: omitTriggerEventPayload(execution.trigger_event),
    condition_log: omitConditionLogValues(execution.condition_log),
    evaluation_trace: omitEvaluationTraceValues(execution.evaluation_trace),
    content_hidden: true,
  };
}

/** An execution row as shown to someone who may see its content. */
export function withRunContentShown<T>(execution: T): T & { content_hidden: false } {
  return { ...execution, content_hidden: false };
}

/** Pick the shape for one execution row. */
export function shapeExecution<T extends RunContentFields>(
  execution: T,
  showContent: boolean,
): T & { content_hidden: boolean } {
  return showContent ? withRunContentShown(execution) : withRunContentHidden(execution);
}

export interface StepContentFields {
  parameters_resolved: unknown;
  response: unknown;
}

/** Pick the shape for one step row (detail_hidden is the field clients already read). */
export function shapeStep<T extends StepContentFields>(
  step: T,
  showContent: boolean,
): T & { detail_hidden: boolean } {
  return showContent
    ? { ...step, detail_hidden: false }
    : { ...step, parameters_resolved: null, response: null, detail_hidden: true };
}
