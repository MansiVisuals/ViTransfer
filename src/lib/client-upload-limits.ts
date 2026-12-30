const MIN_BATCH_LIMIT = 10
const UNFINISHED_UPLOADS_PER_BATCH_FILE = 10

/**
 * How many unfinished uploads one share session may hold at a time.
 *
 * Scaled from the per-batch file limit in settings, so a full batch is always
 * allowed with room for attempts that were abandoned: an abandoned record
 * counts until upload cleanup removes it.
 */
export function maxUnfinishedClientUploads(perBatchLimit: number | null | undefined): number {
  return Math.max(perBatchLimit ?? MIN_BATCH_LIMIT, MIN_BATCH_LIMIT) * UNFINISHED_UPLOADS_PER_BATCH_FILE
}
