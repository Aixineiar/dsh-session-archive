/**
 * Session-archive operations over the composed Host services.
 *
 * This module is the thin facade: it assembles the shared core and the
 * listing, maintenance, deletion and compensation sections into the service
 * surface the route and the tests call. Each section is a pure move of the
 * code that used to live in this one closure (see the module docs):
 *
 * - `archive-core.js` — shared state, logger facade, queue store, id gate,
 *   activity gate, title cache;
 * - `archive-listing.js` — environment resolution, list payload, residue and
 *   orphan diagnosis/cleanup;
 * - `archive-maintenance.js` — list-cache rebuild, idle archiving, directory
 *   resolution and registry archive/unarchive batches;
 * - `archive-delete.js` — admission, planning, artifact removal, bookkeeping,
 *   cascade expansion, batch delete and footprint;
 * - `archive-compensation.js` — single-flight compensation pass over the
 *   durable pending-deletion queues.
 *
 * The operation semantics (stage order, refusal vocabulary, partial/deferred
 * outcomes) are documented on the delete stage functions in
 * `archive-delete.js` and unchanged by the split.
 *
 * @module dsh-session-archive/archive-service
 */
import { createCore, MAX_IDS, reasonOf } from './archive-core.js'
import { createListing } from './archive-listing.js'
import { createMaintenance } from './archive-maintenance.js'
import { createDeletion } from './archive-delete.js'
import { createCompensation } from './archive-compensation.js'

export { MAX_IDS, reasonOf }

/**
 * Build one archive service bound to a filesystem surface.
 *
 * The effects bag exists so failure paths can be exercised without a real
 * read-only file or a wedged directory: production always uses `node:fs`.
 * @param options - `{ effects, now, homeDir, logger, notify }`.
 * @returns the service surface used by the route and by tests.
 */
export function createService(options = {}) {
  const core = createCore(options)
  Object.assign(core, createListing(core))
  Object.assign(core, createMaintenance(core))
  Object.assign(core, createDeletion(core))
  const { compensate } = createCompensation(core)

  /* The service holds no plugin-owned handle that has to be released on unload:
   * durable state is written per operation and every other store belongs to the
   * Host. Kept as the unload seam for callers that dispose the service. */
  async function dispose() {}

  return {
    normalizeIds: core.normalizeIds,
    readArchivedSet: core.readArchivedSet,
    listSessions: core.listSessions,
    archiveMany: core.archiveMany,
    unarchiveMany: core.unarchiveMany,
    deleteMany: core.deleteMany,
    footprint: core.footprint,
    residue: core.residue,
    purgeResidue: core.purgeResidue,
    diagnoseOrphans: core.diagnoseOrphans,
    cleanOrphans: core.cleanOrphans,
    archiveIdle: core.archiveIdle,
    diagnoseCaches: core.diagnoseCaches,
    rebuildCaches: core.rebuildCaches,
    openDir: core.openDir,
    archiveWorkspace: core.archiveWorkspace,
    compensate,
    dispose,
  }
}
