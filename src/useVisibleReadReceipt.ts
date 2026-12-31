import { useEffect, type RefObject } from 'react';
import { api } from './api';
import { updateAppBadge } from './notifications';

export function useVisibleReadReceipt(
  scroller: RefObject<HTMLDivElement | null>,
  chatId: string | undefined,
  messageId: string | undefined,
  blocked: boolean,
  connected: boolean,
) {
  useEffect(() => {
    const root = scroller.current;
    const message = messageId ? document.getElementById(`message-${messageId}`) : null;
    if (!root || !message || !chatId || !messageId || blocked || !connected) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sent = false;
    let disposed = false;
    const visible = () => {
      if (document.hidden || !document.hasFocus() || document.querySelector('[aria-modal="true"]'))
        return false;
      const box = message.getBoundingClientRect();
      const area = root.getBoundingClientRect();
      const viewport = window.visualViewport;
      const top = viewport?.offsetTop ?? 0;
      const bottom = top + (viewport?.height ?? innerHeight);
      return (
        Math.min(box.bottom, area.bottom, bottom) - Math.max(box.top, area.top, top) >=
          Math.min(48, box.height) &&
        box.right > area.left &&
        box.left < area.right
      );
    };
    const check = () => {
      clearTimeout(timer);
      if (sent || disposed || !visible()) return;
      // Avoid acknowledging a message briefly crossed during restoration or a
      // search jump. Long replies count when a readable portion is on screen.
      timer = setTimeout(() => {
        if (disposed || sent || !visible()) return;
        sent = true;
        void api<{ unreadCount: number }>(`/conversations/${chatId}/read`, { messageId })
          .then(({ unreadCount }) => {
            if (!disposed) updateAppBadge(unreadCount);
          })
          .catch(() => {
            sent = false;
          });
      }, 400);
    };
    const intersection = new IntersectionObserver(check, { root, threshold: [0, 0.01, 1] });
    intersection.observe(message);
    // Some panels own their open state. Recheck when such a dialog closes.
    const dialogs = new MutationObserver(check);
    dialogs.observe(document.body, { childList: true, subtree: true });
    root.addEventListener('scroll', check, { passive: true });
    window.addEventListener('focus', check);
    window.addEventListener('blur', check);
    window.visualViewport?.addEventListener('resize', check);
    document.addEventListener('visibilitychange', check);
    check();
    return () => {
      disposed = true;
      clearTimeout(timer);
      intersection.disconnect();
      dialogs.disconnect();
      root.removeEventListener('scroll', check);
      window.removeEventListener('focus', check);
      window.removeEventListener('blur', check);
      window.visualViewport?.removeEventListener('resize', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [chatId, messageId, blocked, connected, scroller]);
}
