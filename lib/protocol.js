/**
 * Wire protocol shared by the Host route and the browser bundle.
 *
 * This is the one source for the route address, the request header carrying the
 * route token, and the code -> message-key vocabulary. `lib/route.js` imports it
 * directly; `scripts/build-client.mjs` imports it at build time and injects the
 * values into `client.js`, so the two halves cannot drift apart by editing one
 * copy. The module has no imports and no side effects: it is safe to load from a
 * bare Node build process as well as from a test.
 *
 * `ERROR_REASONS` is the complete browser-facing map (server wire codes plus the
 * codes the page synthesises for a response with no usable body). Every server
 * wire code lives in `ERROR_CODES`; a contract test asserts both that the map
 * covers that list and that the server sources never invent a code outside it.
 *
 * @module dsh-session-archive/protocol
 */

/** Package name; the client bundle's module id must equal this. */
export const PACKAGE_NAME = '@aixineiar/dsh-session-archive'

/** Unscoped bundle id used by settings slots and derived CSS/toolbar ids. */
export const PLUGIN_ID = PACKAGE_NAME.slice(PACKAGE_NAME.lastIndexOf('/') + 1)

/** Route path the browser half posts to. */
export const ROUTE_PATH = `/${PLUGIN_ID}/api`

/** Header carrying the route token. */
export const TOKEN_HEADER = 'x-dsh-session-archive-token'

/**
 * Every `error`/`detail`/`remaining` code the server may put on the wire, mapped
 * to the dictionary key the page uses to explain it.
 *
 * Includes the browser-only codes the transport synthesises (`route-refused`,
 * `route-missing`, `route-status`) and `nothing-to-delete`, which the page uses
 * when a delete outcome carries no failed row. Order mirrors the code list.
 */
export const ERROR_REASONS = Object.freeze({
  /* Route and transport refusals. */
  'cross-origin request rejected': 'routeRejected',
  unauthorized: 'routeTokenStale',
  'POST only': 'routeStatus',
  'application/json required': 'reasonInternal',
  'invalid request body': 'reasonInternal',
  'request-too-large': 'reasonInternal',
  'realtime-unavailable': 'reasonInternal',
  'unknown operation': 'reasonInternal',
  'internal-error': 'reasonInternal',
  'invalid-id': 'reasonInvalidId',

  /* Service-level refusals. */
  'archive-state-unavailable': 'archiveUnavailable',
  'storage-unreadable': 'reasonReadFailed',
  'cache-unavailable': 'reasonCacheUnavailable',
  'invalid-days': 'reasonInvalidDays',
  'no-workspace': 'reasonNoWorkspace',
  'workspace-missing': 'reasonWorkspaceMissing',
  'unknown-workspace': 'reasonUnknownWorkspace',
  'unsupported-backend': 'reasonUnsupportedBackend',
  'non-jsonl': 'reasonUnsupportedBackend',
  'queue-write-failed': 'reasonQueueFailed',
  'queue-full': 'reasonQueueFull',
  'workspace-state-unavailable': 'reasonWorkspaceUnavailable',

  /* Per-Session delete, cleanup and cache outcomes. */
  'no-artifact': 'reasonNoArtifact',
  'unexpected-layout': 'reasonUnexpectedLayout',
  'stat-missing': 'reasonNoArtifact',
  'read-failed': 'reasonReadFailed',
  'stat-failed': 'reasonReadFailed',
  'findLog-failed': 'reasonReadFailed',
  'scan-failed': 'reasonReadFailed',
  none: 'reasonUnknown',
  'header-unreadable': 'reasonHeaderUnreadable',
  'unlink-failed': 'reasonUnlinkFailed',
  'rmdir-failed': 'reasonUnlinkFailed',
  'verify-failed': 'reasonVerifyFailed',
  'log-still-present': 'reasonVerifyFailed',
  'still-accounted': 'reasonVerifyFailed',
  'still-archived': 'reasonVerifyFailed',
  'still-pinned': 'reasonVerifyFailed',
  'still-resident': 'reasonRunning',
  'cache-failed': 'reasonCacheFailed',
  'backup-delete-failed': 'reasonCacheFailed',
  'cache-write-unconfirmed': 'reasonCacheUnconfirmed',
  'rewind-failed': 'reasonRewindFailed',
  'spill-failed': 'reasonSpillFailed',
  'home-unknown': 'reasonInternal',
  'invalid-name': 'reasonInternal',
  busy: 'reasonBusy',
  'not-archived': 'reasonNotArchived',
  running: 'reasonRunning',
  active: 'reasonRunning',
  unknown: 'reasonUnknown',
  'schedule-failed': 'reasonScheduleFailed',

  /* Codes the page itself produces when no server code survives. */
  'nothing-to-delete': 'reasonNothingToDelete',
  'route-refused': 'routeRefused',
  'route-missing': 'routeMissing',
  'route-status': 'routeStatus',
})

/**
 * The server wire vocabulary (top-level `error` fields and per-row `error`,
 * `detail` or `remaining` fields). A subset of the keys of `ERROR_REASONS`.
 */
export const ERROR_CODES = Object.freeze([
  'cross-origin request rejected',
  'unauthorized',
  'POST only',
  'application/json required',
  'invalid request body',
  'request-too-large',
  'realtime-unavailable',
  'unknown operation',
  'internal-error',
  'invalid-id',
  'archive-state-unavailable',
  'storage-unreadable',
  'cache-unavailable',
  'invalid-days',
  'no-workspace',
  'workspace-missing',
  'unknown-workspace',
  'unsupported-backend',
  'non-jsonl',
  'queue-write-failed',
  'queue-full',
  'workspace-state-unavailable',
  'no-artifact',
  'unexpected-layout',
  'stat-missing',
  'read-failed',
  'stat-failed',
  'findLog-failed',
  'scan-failed',
  'none',
  'header-unreadable',
  'unlink-failed',
  'rmdir-failed',
  'verify-failed',
  'log-still-present',
  'still-accounted',
  'still-archived',
  'still-pinned',
  'still-resident',
  'cache-failed',
  'backup-delete-failed',
  'cache-write-unconfirmed',
  'rewind-failed',
  'spill-failed',
  'home-unknown',
  'invalid-name',
  'busy',
  'not-archived',
  'running',
  'active',
  'unknown',
  'schedule-failed',
])

/** Codes that exist only in the browser, never on the wire. */
export const CLIENT_ERROR_CODES = Object.freeze([
  'nothing-to-delete',
  'route-refused',
  'route-missing',
  'route-status',
])

/**
 * Admission rule names the route may put beside `cross-origin request rejected`,
 * mapped to the dictionary key that sharpens the message. `origin-unparsable` is
 * the same class of refusal as `origin-not-local` for the reader.
 */
export const ADMISSION_REASONS = Object.freeze({
  'host-not-local': 'routeNotLocalHost',
  'peer-not-loopback': 'routeNotLocalPeer',
  'origin-not-local': 'routeNotLocalOrigin',
  'origin-unparsable': 'routeNotLocalOrigin',
  'cross-site': 'routeRejected',
})

/** Every admission rule name; a mirror of `ADMISSION_REASONS`' keys. */
export const ADMISSION_RULES = Object.freeze(Object.keys(ADMISSION_REASONS))
