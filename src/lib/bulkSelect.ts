/**
 * The bulk-select session in the conversation list: the state machine
 * behind the multi-select bar (ConversationList). Three phases:
 *
 *   idle — no multi-select session (the bar is hidden).
 *   selecting — checkboxes are shown, the bar is up, the selection may
 *     be empty (all action buttons disabled) or hold ids.
 *   confirming-delete — the bulk-delete confirm dialog is open over
 *     the bar; dismissing it returns to `selecting` with the
 *     selection intact, confirming it deletes every selected id and
 *     ends the session.
 *
 * Pure (no React, no side effects) so the session logic is
 * unit-tested in `tests/bulkSelect.test.ts`; ConversationList holds
 * the state with `useState` and applies these transitions. The
 * component owns the actual per-id effects (archive/mute/mark-read/
 * delete) and the blocked-rows guard — the machine only decides
 * which ids a confirmed delete hands over.
 */
export type BulkSelectState =
  | { readonly phase: "idle" }
  | { readonly phase: "selecting"; readonly selected: ReadonlySet<string> }
  | {
      readonly phase: "confirming-delete";
      readonly selected: ReadonlySet<string>;
    };

export const idleBulkSelect: BulkSelectState = { phase: "idle" };

/** The current selection, or null when there is no session. */
export function bulkSelection(
  state: BulkSelectState,
): ReadonlySet<string> | null {
  return state.phase === "idle" ? null : state.selected;
}

/** Enter multi-select with one conversation already checked. */
export function startBulkSelect(id: string): BulkSelectState {
  return { phase: "selecting", selected: new Set([id]) };
}

/** Check or uncheck one row. Only meaningful while selecting. */
export function toggleBulkSelection(
  state: BulkSelectState,
  id: string,
): BulkSelectState {
  if (state.phase !== "selecting") return state;
  const next = new Set(state.selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return { phase: "selecting", selected: next };
}

/**
 * Leave multi-select with no changes — the Cancel button, and the
 * exit after any bulk action. From any phase, including an open
 * confirm dialog.
 */
export function cancelBulkSelect(_state: BulkSelectState): BulkSelectState {
  return idleBulkSelect;
}

/**
 * The bulk Delete button: open the confirm dialog. A no-op with an
 * empty selection (the button is disabled then, so this is the
 * belt-and-braces guard) and outside a session.
 */
export function requestBulkDelete(state: BulkSelectState): BulkSelectState {
  if (state.phase !== "selecting" || state.selected.size === 0) return state;
  return { phase: "confirming-delete", selected: state.selected };
}

/**
 * Dismiss the confirm dialog (Cancel, backdrop, Escape): back to
 * selecting with the selection untouched — the user stays in
 * multi-select.
 */
export function dismissBulkDelete(state: BulkSelectState): BulkSelectState {
  if (state.phase !== "confirming-delete") return state;
  return { phase: "selecting", selected: state.selected };
}

/**
 * Confirm the delete: every selected id is handed over for deletion
 * and the session ends. Outside the confirm dialog there is nothing
 * to delete and the state is untouched.
 */
export function confirmBulkDelete(state: BulkSelectState): {
  state: BulkSelectState;
  deletedIds: string[];
} {
  if (state.phase !== "confirming-delete") {
    return { state, deletedIds: [] };
  }
  return { state: idleBulkSelect, deletedIds: [...state.selected] };
}

/** The bulk-delete confirm copy, with the count in the body. */
export function bulkDeleteConfirmCopy(count: number): {
  title: string;
  body: string;
} {
  return {
    title: "Delete conversations?",
    body: `Delete ${count} conversations? They will be removed from this device.`,
  };
}
