import { create } from 'zustand';
import type { Workbench, WorkbenchAction } from '@agent-office/shared';
import { apiClient } from '../api/client';

type State = { board?: Workbench; error?: string };
export const useWorkbench = create<State>(() => ({}));
let pending = Promise.resolve();
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let refreshing = false;

// Serialize mutations: a slow focus response cannot overwrite a newer selection.
export function updateBoard(action?: WorkbenchAction) {
  pending = pending.then(async () => {
    try {
      const board = await apiClient.workbench(action);
      useWorkbench.setState({ board, error: undefined });
    } catch (err) {
      useWorkbench.setState({ error: err instanceof Error ? err.message : '项目总览刷新失败' });
    }
  });
  return pending;
}
export function refreshBoardSoon() {
  // Only the mounted project bar subscribes to overview updates. A recovery-only
  // client must not start an extra background read on every socket reconnect.
  if (refreshTimer || !useWorkbench.getState().board) return;
  refreshTimer = setTimeout(async () => {
    refreshTimer = undefined;
    if (refreshing) { refreshBoardSoon(); return; }
    refreshing = true;
    try { await updateBoard(); } finally { refreshing = false; }
  }, 350);
}
