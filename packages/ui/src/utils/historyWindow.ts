import type { ChatMessage } from '@agent-office/shared';

export const HISTORY_PAGE_SIZE = 100;

// Anchor the right edge by message identity, not by offset from the live tail.
// A resumed snapshot can contain new messages or remove a transient stream.
export function historyWindow(messages: ChatMessage[], endId?: string) {
  const total = messages.length;
  const anchor = endId ? messages.findIndex(m => m.id === endId) : -1;
  const end = anchor < 0 ? total : anchor + 1;
  const start = Math.max(0, end - HISTORY_PAGE_SIZE);
  const next = Math.min(total, end + HISTORY_PAGE_SIZE);
  // Preserve a single keyed instance of each actionable card, including its draft.
  const visible = total <= HISTORY_PAGE_SIZE ? messages : messages.filter((m, i) =>
    (i >= start && i < end) || m.planPayload?.status === 'PENDING' || m.streaming ||
    (m.type === 'SUPERVISOR_PLAN' && !m.planPayload));
  return {
    visible, start, end, total,
    older: messages[start - 1]?.id,
    newer: next === total ? undefined : messages[next - 1].id,
    pending: visible.filter(m => m.planPayload?.status === 'PENDING').length,
  };
}
