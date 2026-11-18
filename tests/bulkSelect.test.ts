/**
 * node:test for the bulk-select session machine in
 * `src/lib/bulkSelect.ts` (pure logic — the bar itself needs React
 * and is device-verified). Run with plain node (no test framework
 * in package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/bulkSelect.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  bulkDeleteConfirmCopy,
  bulkSelection,
  cancelBulkSelect,
  confirmBulkDelete,
  dismissBulkDelete,
  idleBulkSelect,
  requestBulkDelete,
  startBulkSelect,
  toggleBulkSelection,
  type BulkSelectState,
} from "../src/lib/bulkSelect.ts";

function selecting(...ids: string[]): BulkSelectState {
  return { phase: "selecting", selected: new Set(ids) };
}

describe("bulk select session", () => {
  test("starting multi-select checks the one conversation", () => {
    const state = startBulkSelect("c1");
    assert.equal(state.phase, "selecting");
    assert.deepEqual([...bulkSelection(state)!], ["c1"]);
  });

  test("toggling checks and unchecks rows", () => {
    let state = startBulkSelect("c1");
    state = toggleBulkSelection(state, "c2");
    assert.deepEqual([...bulkSelection(state)!].sort(), ["c1", "c2"]);
    state = toggleBulkSelection(state, "c1");
    assert.deepEqual([...bulkSelection(state)!], ["c2"]);
  });

  test("toggling outside a session is a no-op", () => {
    assert.equal(toggleBulkSelection(idleBulkSelect, "c1"), idleBulkSelect);
  });

  test("Cancel exits multi-select with no changes", () => {
    const before = selecting("c1", "c2", "c3");
    const state = cancelBulkSelect(before);
    assert.equal(state.phase, "idle");
    assert.equal(bulkSelection(state), null);
    // The selection the session held is untouched by the exit.
    assert.deepEqual([...bulkSelection(before)!].sort(), ["c1", "c2", "c3"]);
  });

  test("Cancel also exits from the open confirm dialog", () => {
    const confirming = requestBulkDelete(selecting("c1", "c2"));
    assert.equal(confirming.phase, "confirming-delete");
    assert.equal(cancelBulkSelect(confirming).phase, "idle");
  });

  test("Delete opens the confirm dialog", () => {
    const state = requestBulkDelete(selecting("c1", "c2"));
    assert.equal(state.phase, "confirming-delete");
    assert.deepEqual([...bulkSelection(state)!].sort(), ["c1", "c2"]);
  });

  test("confirm deletes all selected and exits multi-select", () => {
    const confirming = requestBulkDelete(selecting("c1", "c2", "c3"));
    const { state, deletedIds } = confirmBulkDelete(confirming);
    assert.deepEqual(deletedIds.sort(), ["c1", "c2", "c3"]);
    assert.equal(state.phase, "idle");
    assert.equal(bulkSelection(state), null);
  });

  test("dismissing the dialog keeps the selection and stays in multi-select", () => {
    const confirming = requestBulkDelete(selecting("c1", "c2"));
    const state = dismissBulkDelete(confirming);
    assert.equal(state.phase, "selecting");
    assert.deepEqual([...bulkSelection(state)!].sort(), ["c1", "c2"]);
  });

  test("the confirm body shows the count", () => {
    const copy = bulkDeleteConfirmCopy(3);
    assert.equal(copy.title, "Delete conversations?");
    assert.equal(
      copy.body,
      "Delete 3 conversations? They will be removed from this device.",
    );
    assert.equal(
      bulkDeleteConfirmCopy(1).body,
      "Delete 1 conversations? They will be removed from this device.",
    );
  });

  test("requesting delete with an empty selection does not open the dialog", () => {
    const empty = selecting();
    assert.equal(requestBulkDelete(empty), empty);
    assert.equal(requestBulkDelete(empty).phase, "selecting");
  });

  test("requesting delete outside a session does nothing", () => {
    assert.equal(requestBulkDelete(idleBulkSelect), idleBulkSelect);
  });

  test("confirming or dismissing outside the dialog is a no-op", () => {
    const state = selecting("c1");
    const { state: afterConfirm, deletedIds } = confirmBulkDelete(state);
    assert.equal(afterConfirm, state);
    assert.deepEqual(deletedIds, []);
    assert.equal(dismissBulkDelete(state), state);
    assert.equal(dismissBulkDelete(idleBulkSelect), idleBulkSelect);
  });
});
