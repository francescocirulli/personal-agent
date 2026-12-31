import { useEffect, useState } from 'react';

// A narrow desktop window still has a hardware keyboard. Touch-first devices
// keep Enter available for newlines, including in landscape orientation.
export function useMobileViewport() {
  const [mobile, setMobile] = useState(() => matchMedia('(pointer: coarse)').matches);
  useEffect(() => {
    const query = matchMedia('(pointer: coarse)');
    const changed = () => setMobile(query.matches);
    query.addEventListener('change', changed);
    return () => query.removeEventListener('change', changed);
  }, []);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!mobile || !viewport) return;
    const root = document.documentElement;
    const reset = () => {
      root.style.removeProperty('--app-height');
      root.style.removeProperty('--app-top');
      root.removeAttribute('data-compact-viewport');
    };
    const update = () => {
      // Do not counteract pinch zoom. The visual viewport also accounts for
      // keyboards that overlay (rather than resize) the layout viewport.
      if (Math.abs(viewport.scale - 1) > 0.01) return reset();
      root.style.setProperty('--app-height', `${viewport.height}px`);
      root.style.setProperty('--app-top', `${viewport.offsetTop}px`);
      root.toggleAttribute('data-compact-viewport', viewport.height < 400);
    };
    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      reset();
    };
  }, [mobile]);
  return mobile;
}
