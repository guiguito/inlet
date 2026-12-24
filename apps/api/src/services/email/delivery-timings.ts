/** The queue's times, in one object that a test may shorten. Nothing else changes them. */
export const deliveryTimings = {
  /** EM-225: how long a claim, or an attempt without an answer, is left to the worker that has it. */
  leaseMs: 120_000,
  /** The queue is read this often besides the nudge after a commit. */
  pollMs: 1_000,
  /** EM-224: within this of the first attempt, a batch is repeated under its key without checking consent again. */
  repeatForMs: 15 * 60_000,
  firstRepeatMs: 30_000,
  /** EM-224: how long a message without an answer waits for an event, and a critical one before it is sent once more. */
  eventWaitMs: 60 * 60_000,
  criticalAfterMs: 5 * 60_000,
};
