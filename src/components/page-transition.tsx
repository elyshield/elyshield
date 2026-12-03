'use client';

import { usePathname } from 'next/navigation';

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
 *
 * No state and no effect: `key={pathname}` is the whole mechanism. A new key
 * remounts the wrapper, and a CSS animation runs on mount, so the animation
 * restarts exactly when the route changes. The earlier version mirrored the
 * pathname into state from an effect, which rendered the new page twice — once
 * with the stale key, once with the fresh one — and the second render is what
 * `react-hooks/set-state-in-effect` warns about. Deriving the key from the prop
 * removes the extra pass entirely.
 */
export function PageTransition({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();

  return (
    <div
      key={pathname}
      className="motion-safe:animate-[as-page-enter_180ms_cubic-bezier(0.22,1,0.36,1)_both]"
    >
      {children}
    </div>
  );
}
