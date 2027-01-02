/** Waits that tests shorten. */
export const delays = {
  /** After a watch for phones that failed, though the server may be able to do it. Until it answers, adb is asked. */
  rewatch: 45_000,
  /** Before the device watch is started again after it ended, and the longest that wait becomes. */
  retrack: 1_000,
  retrackMax: 30_000,
  /** How long a closed panel still listens where that starts nothing, in case it is soon opened again. */
  rest: 10_000
}

/** Twice as long after each failure in a row. */
export const retrackDelay = (failures: number) => Math.min(delays.retrack * 2 ** failures, delays.retrackMax)
