/**
 * Small helpers shared by the server-side modules.
 *
 * These were copied into several files. Keeping one implementation means an
 * optional Host service is resolved the same way everywhere and every log line
 * renders a thrown value with the same text.
 *
 * @module dsh-session-archive/util
 */

/**
 * Read one service without requiring it in the plugin's inject list.
 *
 * `ctx.get` answers `undefined` for a name nobody provided and does not throw
 * (cordis `reflect.ts`); the try/catch covers a context that is not a cordis one
 * at all — a test fixture, or a future Host.
 * @param ctx - Host plugin context.
 * @param name - service name.
 * @returns the service, or undefined when it is not provided.
 */
export function serviceOf(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]
  } catch {
    return undefined
  }
}

/**
 * Render a thrown value (or a plain error code) as one log-safe sentence.
 * @param error - thrown value, code string, or anything else.
 * @returns the message text, never undefined.
 */
export function messageOf(error) {
  if (error === null || error === undefined) return 'unknown failure'
  if (typeof error === 'string') return error
  if (typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}
