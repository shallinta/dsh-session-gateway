/**
 * Pure session-log cursor. The cursor is a contiguous prefix, never a high-water
 * mark: local evidence and gap frames may be useful but cannot move it.
 * `null` means unknown; -1 means a known empty log.
 */
export const emptyCursor = (generation = 0) => ({ generation, cursor: null })

export function nextLogGeneration(state) {
  return { generation: state.generation + 1, cursor: null }
}

export function reduceCursor(state, observation) {
  if (observation === null || typeof observation !== 'object') {
    return { state, accepted: false, reason: 'invalid-observation' }
  }
  const kind = observation.kind
  if (!Number.isInteger(observation.generation) || observation.generation < state.generation) {
    return { state, accepted: false, reason: 'stale-generation' }
  }
  if (observation.generation > state.generation) {
    if (kind !== 'baseline') return { state, accepted: false, reason: 'baseline-required' }
    const through = Number.isInteger(observation.throughSeq) ? observation.throughSeq : -1
    return { state: { generation: observation.generation, cursor: through }, accepted: true, kind }
  }
  if (kind === 'baseline') {
    const through = Number.isInteger(observation.throughSeq) ? observation.throughSeq : -1
    if (state.cursor !== null && through < state.cursor && observation.allowLower !== true) {
      return { state, accepted: false, reason: 'stale-baseline' }
    }
    return { state: { generation: state.generation, cursor: through }, accepted: true, kind }
  }
  if (kind === 'local' || kind === 'evidence') {
    return { state, accepted: true, kind }
  }
  if (kind !== 'delta') return { state, accepted: false, reason: 'gap-or-failure' }
  if (state.cursor === null) return { state, accepted: false, reason: 'cursor-unknown' }
  if (!Number.isInteger(observation.fromSeq) || observation.fromSeq !== state.cursor + 1) {
    return { state, accepted: false, reason: 'gap' }
  }
  if (!Number.isInteger(observation.throughSeq) || observation.throughSeq < observation.fromSeq) {
    return { state, accepted: false, reason: 'invalid-interval' }
  }
  if (observation.throughSeq <= state.cursor) return { state, accepted: true, kind }
  return { state: { generation: state.generation, cursor: observation.throughSeq }, accepted: true, kind }
}
