/**
 * One rule for both tools that write to the user's workspace.
 *
 * `agent/pre-step` marks a turn preview-only when the user asked to look, review
 * or not apply. `lmo_apply_patch` already refused those turns; rolling a patch
 * back writes to the workspace too, so it has to answer to the same rule. Keeping
 * the check here means a future write path cannot quietly skip it.
 */
export function requireWritable(turn: { preview: boolean }) {
  if (turn.preview) throw new Error('LMO_PREVIEW_ONLY')
}
