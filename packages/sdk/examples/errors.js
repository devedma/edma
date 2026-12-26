"use strict";
// Example (integration guide, "Integrating trade settlement into an ERP/marketplace", error
// handling): turn any revert the SDK throws into an action for the integration's retry logic.
//
// A rejected claim is NOT an error: `settle` returns `settled: false` with the outcome and its
// E_* reason. Only caller errors, pauses and broken wiring revert; the SDK throws them as an
// `EdmaRevertError` that names the custom error.
//
// Tested by packages/contracts/test/sdk/Examples.test.js.
const { decodeError } = require("@edma/sdk");

// #region classify
/** What to do about a revert, by custom error name. */
const ACTIONS = {
  // a pause: nothing was recorded; retry the same call after the unpause (read pauseState())
  EnforcedPause: "retry-after-unpause",
  GatePaused: "retry-after-unpause",
  // the work was done before: read the state, do not resend
  OrderExists: "already-done",
  MilestoneNotPending: "already-done",
  // the order or milestone is closed for good
  OrderIsCancelled: "stop",
  // the order is not in the state the call needs (e.g. cancelMilestone before funding)
  OrderNotFunded: "read-state",
  OrderNotCreated: "read-state",
  OrderNotOpen: "read-state",
  // fix the request
  OrderNotFound: "fix-request",
  MilestoneNotFound: "fix-request",
  TooManyAttestations: "fix-request",
  InsufficientFreeBalance: "fix-request",
  ERC20InsufficientBalance: "fix-request",
  // onboarding is incomplete (closed loop, D-30): the admin must admit the recipient
  RecipientNotParticipant: "onboarding",
  // the sending key lacks the role
  AccessControlUnauthorizedAccount: "wrong-key",
  // configuration on the EDMA side: report it, do not retry
  NotConsumer: "escalate",
  FeeRecipientIsHolder: "escalate",
};

function classifyError(error) {
  const decoded = decodeError(error); // also accepts raw revert data
  if (!decoded) return { action: "not-a-revert", errorName: "", message: error instanceof Error ? error.message : String(error) };
  return { action: ACTIONS[decoded.name] ?? "escalate", errorName: decoded.name, args: decoded.args, message: decoded.message };
}
// #endregion classify

module.exports = { ACTIONS, classifyError };
