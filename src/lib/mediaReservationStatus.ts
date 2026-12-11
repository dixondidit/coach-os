// Media Upload Reservations that are closed (#507): a dismissed or abandoned
// reservation no longer guards its provider id, so ADR 0037 cleanup may be
// deleting it. Image verification, remote import and Stream reconciliation
// refuse to finalize one, and share these so the rule lives in one place.

/** True for a dismissed or abandoned reservation. */
export function isClosedReservationStatus(status: string) {
  return status === 'abandoned' || status === 'dismissed';
}

/**
 * Bound to a reservation id and the provider attempt being finalized: a row
 * while that reservation is still open on that same attempt. Finalizing
 * inserts the catalogue row only `WHERE EXISTS` this, in the same batch as the
 * status change, so a closure or a newer attempt that wins the race never
 * leaves a catalogue row for something cleanup may be deleting.
 */
export const OPEN_ATTEMPT_SQL = "SELECT 1 FROM media_upload_reservations WHERE id = ? AND provider_asset_id = ? AND status NOT IN ('abandoned', 'dismissed')";
