/**
 * Pure admission rules for one task's snapshots. No map, no I/O.
 * `accepted` is the last committed record; `task` only supplies the persisted
 * live progress seed after a restart.
 */
export function decideSnapshot(accepted, { version, observedAt, throughSeq, authoritative = false }) {
  if (accepted === undefined) return { accept: true, rollback: false }
  if (accepted.floorVersion !== undefined && version < accepted.floorVersion) {
    return { accept: false, rollback: false }
  }
  if (throughSeq < accepted.throughSeq) {
    if (!authoritative) return { accept: false, rollback: false }
    if (!(Number.isFinite(observedAt) && observedAt > (accepted.acceptedAt ?? 0))) {
      return { accept: false, rollback: false }
    }
    return { accept: true, rollback: true }
  }
  return { accept: true, rollback: false }
}

export function nextAccepted(previous, context, throughSeq, rollback, acceptedAt) {
  const issued = Number.isFinite(context.snapshotIssuedThrough)
    ? context.snapshotIssuedThrough : context.snapshotVersion
  return {
    version: Math.max(previous?.version ?? -Infinity, context.snapshotVersion),
    throughSeq: rollback ? throughSeq : Math.max(previous?.throughSeq ?? -1, throughSeq),
    acceptedAt,
    ...(rollback
      ? { floorVersion: Math.max(previous?.floorVersion ?? 0, issued + 1) }
      : (previous?.floorVersion !== undefined ? { floorVersion: previous.floorVersion } : {})),
  }
}
