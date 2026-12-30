/**
 * Due dates are stored as noon UTC of the chosen calendar day.
 * Returns that calendar day as a local Date at midnight, so it reads the same in every time zone.
 */
export function dueDateToLocalDay(dueDate: string | Date): Date {
  const date = new Date(dueDate)
  return new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}
