/**
 * The error model of section 9.5: a stable machine-readable code, a human message,
 * optional field- or question-level details, and an appropriate HTTP status.
 *
 * Every code in ERROR_STATUS is part of the public API contract. Adding a code is a
 * compatible change; changing a code's meaning or status is not.
 */
export const ERROR_STATUS = {
  // --- Request shape -------------------------------------------------------
  malformed_json: 400,
  validation_failed: 400,
  unsupported_media_type: 415,
  payload_too_large: 413,

  // --- Authentication and authorization -----------------------------------
  unauthenticated: 401,
  invalid_credentials: 401,
  invalid_api_key: 401,
  revoked_api_key: 401,
  insufficient_scope: 403,
  forbidden: 403,

  /** `Inlet-As` names somebody else than who is signed in: another tab of the browser signed out and in again. */
  signed_in_as_another: 409,

  // --- Resources -----------------------------------------------------------
  project_not_found: 404,
  feedback_database_not_found: 404,
  feedback_database_inaccessible: 403,
  submission_not_found: 404,
  attachment_not_found: 404,
  credential_not_found: 404,
  not_found: 404,
  name_conflict: 409,

  // --- Form versions -------------------------------------------------------
  form_not_published: 409,
  form_version_unknown: 404,
  form_version_mismatch: 409,
  form_template_invalid: 400,
  stale_draft_revision: 409,
  no_previous_version: 409,

  // --- Submission intents --------------------------------------------------
  intent_not_found: 404,
  intent_invalid_token: 401,
  intent_expired: 410,
  intent_payload_conflict: 409,
  submission_deleted: 410,

  // --- Answers -------------------------------------------------------------
  unknown_question: 400,
  missing_required_answer: 400,
  invalid_answer: 400,
  invalid_option: 400,
  invalid_email: 400,
  answer_too_long: 400,
  client_context_too_large: 413,

  // --- Attachments ---------------------------------------------------------
  unsupported_image_format: 400,
  animated_image_rejected: 400,
  image_too_many_pixels: 400,
  file_too_large: 413,
  too_many_uploads: 429,
  too_many_attachments: 400,
  attachment_reference_invalid: 400,
  attachment_already_bound: 409,
  /**
   * The malware scanner rejected the file. A client error, not a server fault: the
   * request was understood and refused, and retrying the same bytes cannot help.
   * `upload_failed` was used here originally, which returned 500 and so told an
   * integrator to retry something that will never succeed.
   */
  malware_detected: 400,
  upload_failed: 500,

  // --- Membership (Release 2 surface, codes reserved by the contract) ------
  invitation_invalid: 400,
  invitation_expired: 410,
  invitation_already_redeemed: 409,
  last_admin_removal: 409,

  // --- Crash Reports (Release 6, Crash Reports PRD section 7.1) -------------
  crash_database_not_found: 404,
  crash_database_inaccessible: 403,
  crash_group_not_found: 404,
  crash_report_not_found: 404,
  crash_release_not_found: 404,
  /** CR-011: an envelope carried a top-level key section 9.1 does not name. The detail path names it. */
  unknown_field: 400,
  /** CR-011: the serialized envelope exceeds 64 KiB. */
  envelope_too_large: 413,
  /** CR-011: a named field is out of bounds or of the wrong shape. The detail path names it. */
  invalid_envelope: 400,

  // --- UX Analytics (Release 8, UX Analytics PRD section 7.4) ---------------
  /**
   * AN-005: creating an analytics database on a deployment without its event store: none
   * configured, or the configured one not yet answered and migrated since the API started.
   * A conflict with the deployment's state, not a fault, so a client does not retry it.
   */
  analytics_not_enabled: 409,
  /** AN-018, UX Analytics 9.4: the event store is unreachable or refused the call. With `Retry-After`. */
  analytics_unavailable: 503,
  /** AN-205: no analytics query slot free for the caller within ten seconds. With `Retry-After`. */
  analytics_busy: 503,
  /** UX Analytics 9.5: a query exceeded the event store's time or memory limit. */
  query_limit_exceeded: 503,
  analytics_database_not_found: 404,
  analytics_database_inaccessible: 403,
  /** AN-001: the deployment already holds its limit of analytics databases (Foundations FD-032). */
  analytics_database_limit: 409,
  /** AN-002: a missing zone, or one the API's or the event store's timezone data does not list. */
  timezone_invalid: 400,
  /** Section 9.2: a query definition outside the contract. The detail path names the field. */
  invalid_query: 400,
  event_not_found: 404,
  funnel_not_found: 404,
  cohort_not_found: 404,
  profile_not_found: 404,
  /** AN-107: the standard Retention cohort cannot be edited or deleted. */
  standard_cohort_immutable: 409,
  /** AN-055: a standard event cannot be deleted or blocked. */
  standard_event_undeletable: 409,
  /** AN-160: a storage setting outside the deployment's bounds, which the message names. */
  storage_setting_out_of_bounds: 400,
  /** AN-010: a batch larger than 256 KiB serialized. */
  batch_too_large: 413,
  /** AN-010: a batch of more than 100 events, or of none. */
  too_many_events: 400,
  /** FD-022: a destructive action whose echoed name or ID does not match. */
  confirmation_mismatch: 400,

  // --- Experiments (Release 15, Experiments PRD section 7.2) -----------------
  experiment_not_found: 404,
  /** A definition outside sections 6.1 to 6.3, with the path. */
  experiment_invalid: 400,
  /** EX-010: the split is not in the active version. */
  experiment_source_missing: 409,
  /** EX-005: the message names the experiment that runs on this key. */
  experiment_key_in_use: 409,
  /** EX-012: this key was drawn otherwise before, and a new draw needs a new one. */
  experiment_key_reused: 409,
  /** EX-002, EX-003: an action the state does not allow, or a change of what a run fixes. */
  experiment_state_conflict: 409,
  /** EX-004: names the limit reached. */
  experiment_limit_reached: 409,
  /** EX-022: longer than what the storage settings surely keep. */
  experiment_window_too_long: 409,

  // --- Remote Config (Release 9, Remote Config PRD section 7.4) --------------
  config_database_not_found: 404,
  /** The fetch route answers this for an unknown database and a foreign one alike. */
  config_database_inaccessible: 403,
  /** A save, an import or a publish outside sections 6.2 and 6.3, with each problem's path. */
  config_template_invalid: 400,
  config_version_not_found: 404,
  config_parameter_not_found: 404,
  config_condition_not_found: 404,
  /** An order that does not list every condition of the draft exactly once. */
  config_condition_order_mismatch: 400,
  /** RC-004: a publish or rollback beyond 10,000 versions. */
  config_version_limit: 409,
  /** An unpublish with no active version. */
  config_not_published: 409,
  /** RC-002: a delivery setting outside the deployment's bounds, which the message and details name. */
  setting_out_of_bounds: 400,

  // --- Email (Release 10, Email PRD section 7.3) -----------------------------
  email_database_not_found: 404,
  email_database_inaccessible: 403,
  /** EM-011. */
  invalid_email_address: 400,
  /** EM-012: another contact holds the user ID; the message names it. */
  user_id_taken: 409,
  /** EM-630: an event about somebody who is no contact, and that did not ask to create one. */
  contact_not_found: 404,
  /** EM-023: the new address, or the two identities given, belong to two contacts. */
  contact_conflict: 409,
  /** EM-023: an upsert would change an address without `changeAddress: true`. */
  address_change_required: 409,
  /** EM-032: only the person undoes their own unsubscribe. */
  contact_unsubscribed: 409,
  /** EM-074: with the reason of EM-050. */
  recipient_suppressed: 409,
  /** EM-063: with the path of what is wrong. */
  segment_invalid: 400,
  /** EM-068. */
  segment_in_use: 409,
  /** EM-037. */
  list_in_use: 409,
  /** EM-072: the same key with another body. */
  idempotency_key_reused: 409,
  /** EM-407: content that cannot be compiled or sent, with each problem's path. */
  content_invalid: 400,
  /** EM-440: with the checks that failed. */
  preflight_failed: 409,
  /** EM-151: with the current count. */
  recipient_count_mismatch: 409,
  /** EM-150: the message links to the page where a person can do it. */
  key_sending_disabled: 403,
  /** EM-005. */
  email_sending_in_progress: 409,
  /** An action the sending's state does not allow, naming the state. */
  sending_state_conflict: 409,
  /** EM-405: a save on an older revision. */
  stale_revision: 409,
  /** EM-203. */
  connection_not_ready: 409,
  /** EM-243. */
  domain_not_verified: 409,
  /** A mail provider refused a configuration call; the message carries its words. */
  provider_refused: 502,
  /** Foundations FD-035: storing a secret on a deployment without INLET_ENCRYPTION_KEY. */
  encryption_key_missing: 409,
  /** EM-007: names the limit reached. */
  email_limit_reached: 409,

  // --- Customer Support (Release 13, Customer Support PRD section 7.4) -------
  support_database_not_found: 404,
  /** The client routes answer this for an unknown database and a foreign one alike. */
  support_database_inaccessible: 403,
  /** No such conversation, or none the caller may read: a client is never told that one exists. */
  conversation_not_found: 404,
  /** SU-034. */
  user_token_required: 401,
  /** FD-036: an altered or expired token, or one of another project. */
  user_token_invalid: 401,
  /** An unknown or ended participant secret. */
  participant_invalid: 401,
  /** SU-064. */
  support_blocked: 403,
  /** SU-037. */
  message_id_reused: 409,
  /** SU-125: nothing is asked about that solution, or not any more. */
  rating_closed: 409,
  /** SU-082: with the entries since. */
  conversation_changed: 409,
  /** SU-017. */
  merge_refused: 409,
  /** SU-064: the domain of a public mailbox provider. */
  block_invalid: 400,
  /** A reply that nobody can receive. */
  recipient_unreachable: 409,
  /** SU-082: taking back a reply after its ten seconds. */
  reply_already_sent: 409,
  /** SU-074, SU-082: what this idempotency key sent was taken back or deleted, and is not sent again. */
  already_taken_back: 409,
  /** SU-151: the message names the tool that proposes. */
  key_replies_disabled: 403,
  /** SU-151. */
  key_reply_limit: 409,
  /** SU-005: names the limit reached. */
  support_limit_reached: 409,
  /** SU-052: whose it is, is not said. */
  support_address_taken: 409,
  /** SU-070: one submission, one conversation in a support database. The details name it. */
  submission_has_conversation: 409,
  /** SU-050, EM-005: replies wait to leave by email, and would be lost. */
  support_replies_pending: 409,
  /** SU-004: the database is being deleted, and nobody waits for that: nothing was written. SU-104: a lookup beside another page did not answer within a second. With `Retry-After`. */
  support_busy: 503,

  // --- Notifications -------------------------------------------------------
  /**
   * Slack refused a message. The Slack error string travels in the message and the
   * details, because that is what tells an operator what to fix.
   */
  slack_delivery_failed: 502,

  // --- Platform ------------------------------------------------------------
  rate_limit_exceeded: 429,
  internal_error: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

/** A field- or question-level detail attached to an error response. */
export type ErrorDetail = {
  /** Stable question ID when the problem is with an answer (FR-054). */
  questionId?: string;
  /** Dotted request path when the problem is with a request field. */
  path?: string;
  /** Where in the text at `path`, counted from 1, when the problem is with email content (EM-407). */
  line?: number;
  column?: number;
  code: string;
  message: string;
};

export type ApiErrorBody = {
  error: {
    code: ErrorCode;
    message: string;
    details?: ErrorDetail[];
  };
};

export function statusForErrorCode(code: ErrorCode): number {
  return ERROR_STATUS[code];
}
