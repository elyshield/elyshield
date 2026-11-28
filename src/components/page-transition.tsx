'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

/**
 * Page enter transition.
 *
 * Why this exists rather than an experimental Next flag: `experimental.
 * viewTransition` in next.config only takes effect when React DOM is the
 * experimental build — react-dom 19.2.4 stable does not expose the transition
 * API, so the flag is inert and route changes still hard-cut. Verified by
 * patching `document.startViewTransition` and clicking a nav link: it was never
 * called.
 *
 * So the enter half is done here, in CSS, on the content that actually changed.
 * The exit half is deliberately not attempted: intercepting every link to delay
 * navigation is how routers get bugs, and an exit you cannot see is worth less
 * than an enter that never misfires.
 *
 * What the user perceives is the part that matters — the new page settles in
 * instead of appearing fully formed. 180ms, 6px, one element, no layout work.
 */
export function PageTransition({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [key, setKey] = useState(pathname);
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      // No animation on the very first paint — the page did not "arrive", the
      // user opened it.
      first.current = false;
      return;
    }
    setKey(pathname);
  }, [pathname]);

  return (
    <div
      // Remounting on the pathname restarts the CSS animation. A class toggle
      // would need a frame of delay to re-trigger; a new element cannot be
      // skipped.
      key={key}
      className="motion-safe:animate-[as-page-enter_180ms_cubic-bezier(0.22,1,0.36,1)_both]"
    >
      {children}
    </div>
  );
}
