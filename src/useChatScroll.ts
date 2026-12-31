import { useLayoutEffect, useRef, useState } from 'react';

type Position = {
  top: number;
  following: boolean;
  anchor?: string;
  offset?: number;
  lastMessage?: string;
};
const key = (id: string) => `personal-agent:reading:${id}`;
function stored(id: string): Position | undefined {
  try {
    const value = JSON.parse(sessionStorage.getItem(key(id)) || 'null');
    if (value && Number.isFinite(value.top) && typeof value.following === 'boolean') return value;
  } catch {
    // Reading must work even when browser storage is unavailable.
  }
}

export function useChatScroll(
  chatId: string | undefined,
  targetMessage: string | null,
  lastMessage: string | undefined,
  preview: string,
  blocked: boolean,
) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const position = useRef<Position>({ top: 0, following: true });
  const latest = useRef({ lastMessage, blocked });
  latest.current = { lastMessage, blocked };
  const [away, setAway] = useState(false);
  const [hasNew, setHasNew] = useState(false);
  const sync = useRef(() => {});

  function goToLatest() {
    following.current = true;
    setAway(false);
    setHasNew(false);
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }

  useLayoutEffect(() => {
    const el = scroller.current;
    const body = content.current;
    if (!chatId || !el || !body) return;
    const saved = stored(chatId);
    following.current = targetMessage ? false : (saved?.following ?? true);
    position.current = saved ?? { top: 0, following: true };
    let frame = 0;
    const capture = () => {
      const top = el.getBoundingClientRect().top;
      const anchor = [...body.querySelectorAll<HTMLElement>('.message')].find(
        (message) => message.getBoundingClientRect().bottom > top,
      );
      position.current = {
        top: el.scrollTop,
        following: following.current,
        anchor: anchor?.id,
        offset: anchor ? anchor.getBoundingClientRect().top - top : undefined,
        lastMessage: following.current
          ? latest.current.lastMessage
          : (position.current.lastMessage ?? latest.current.lastMessage),
      };
    };
    const persist = () => {
      try {
        sessionStorage.setItem(key(chatId), JSON.stringify(position.current));
      } catch {
        // Position is still retained in memory until this chat unmounts.
      }
    };
    const save = () => {
      capture();
      persist();
    };
    const restore = () => {
      const p = position.current;
      const anchor = p.anchor ? document.getElementById(p.anchor) : null;
      if (anchor && body.contains(anchor) && Number.isFinite(p.offset)) {
        el.scrollTop +=
          anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - p.offset!;
      } else el.scrollTop = p.top;
    };
    const update = () => {
      if (following.current && !latest.current.blocked) el.scrollTop = el.scrollHeight;
      else restore();
    };
    sync.current = update;
    const onScroll = () => {
      following.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 64;
      setAway(!following.current);
      if (following.current) setHasNew(false);
      cancelAnimationFrame(frame);
      capture();
      frame = requestAnimationFrame(persist);
    };
    const target = targetMessage ? document.getElementById(`message-${targetMessage}`) : null;
    if (target && body.contains(target)) {
      el.scrollTop +=
        target.getBoundingClientRect().top -
        el.getBoundingClientRect().top -
        Math.max(0, (el.clientHeight - target.offsetHeight) / 2);
    } else update();
    setAway(!following.current);
    setHasNew(!following.current && !!saved && saved.lastMessage !== lastMessage);
    save();
    el.addEventListener('scroll', onScroll, { passive: true });
    // Images, composer growth and keyboard changes can change geometry without
    // adding a message. Preserve the visible anchor or follow the bottom.
    const observer = new ResizeObserver(update);
    observer.observe(el);
    observer.observe(body);
    window.addEventListener('pagehide', save);
    return () => {
      cancelAnimationFrame(frame);
      // React may already have removed the DOM. Persist the last captured
      // position instead of measuring a detached, zero-sized scroll container.
      persist();
      el.removeEventListener('scroll', onScroll);
      observer.disconnect();
      window.removeEventListener('pagehide', save);
      sync.current = () => {};
    };
  }, [chatId, targetMessage]);

  const previous = useRef({ chatId, lastMessage, preview });
  useLayoutEffect(() => {
    const before = previous.current;
    if (
      before.chatId === chatId &&
      (before.lastMessage !== lastMessage || (preview && before.preview !== preview)) &&
      !following.current
    )
      setHasNew(true);
    previous.current = { chatId, lastMessage, preview };
    sync.current();
  }, [chatId, lastMessage, preview, blocked]);

  return { scroller, content, away, hasNew, goToLatest };
}
