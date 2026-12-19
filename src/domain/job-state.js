export const JobStatus = Object.freeze({
  QUEUED: "queued",
  RUNNING: "running",
  COMPLETED: "completed",
  FAILED: "failed",
  CANCELLED: "cancelled",
});

export const TERMINAL_STATUSES = Object.freeze([JobStatus.COMPLETED, JobStatus.FAILED, JobStatus.CANCELLED]);

const transitions = Object.freeze({
  claim: { from: [JobStatus.QUEUED], to: JobStatus.RUNNING, actors: ["worker"] },
  reclaim: { from: [JobStatus.RUNNING], to: JobStatus.RUNNING, actors: ["worker"] },
  complete: { from: [JobStatus.RUNNING], to: JobStatus.COMPLETED, actors: ["worker"] },
  fail: { from: [JobStatus.QUEUED, JobStatus.RUNNING], to: JobStatus.FAILED, actors: ["worker"] },
  requeue: { from: [JobStatus.RUNNING], to: JobStatus.QUEUED, actors: ["worker"] },
  cancel: { from: [JobStatus.QUEUED], to: JobStatus.CANCELLED, actors: ["owner", "admin"] },
  retry: { from: [JobStatus.FAILED], to: JobStatus.QUEUED, actors: ["admin"] },
});

export class TransitionError extends Error {
  constructor(action, from, reason = "invalid_transition") {
    super(`Cannot ${action} a job that is ${from}`);
    this.name = "TransitionError";
    this.action = action;
    this.from = from;
    this.reason = reason;
  }
}

export function listTransitions() {
  return Object.entries(transitions).map(([action, rule]) => ({ action, ...rule }));
}

export function nextStatus(action, from, actor) {
  const rule = Object.hasOwn(transitions, action) ? transitions[action] : null;
  if (!rule) throw new TransitionError(action, from, "unknown_action");
  if (!rule.actors.includes(actor)) throw new TransitionError(action, from, "actor_not_allowed");
  if (!rule.from.includes(from)) throw new TransitionError(action, from, "invalid_transition");
  return rule.to;
}

export function canTransition(action, from, actor) {
  try {
    nextStatus(action, from, actor);
    return true;
  } catch {
    return false;
  }
}

export function allowedFromStatuses(action) {
  const rule = Object.hasOwn(transitions, action) ? transitions[action] : null;
  if (!rule) throw new TransitionError(action, "unknown", "unknown_action");
  return [...rule.from];
}
