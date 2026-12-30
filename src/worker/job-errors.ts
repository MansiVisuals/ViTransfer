import { UnrecoverableError } from 'bullmq'
import { ProcessTimeoutError } from '../lib/process-watchdog'

/**
 * The error a job processor should rethrow.
 * A child process that hung on a file hangs on it again, so its timeout is not retried.
 */
export function toJobError(error: unknown): unknown {
  return error instanceof ProcessTimeoutError ? new UnrecoverableError(error.message) : error
}
