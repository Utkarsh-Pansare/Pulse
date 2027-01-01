import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

type Tip = { id: string; trigger: HTMLButtonElement; text: string };
type OpenTip = Tip & { mode: 'hover' | 'focus' | 'pinned' };
type HelpContext = {
  active: OpenTip | null;
  show(tip: Tip, mode: 'hover' | 'focus' | 'pin'): void;
  hide(id: string): void;
  leave(id: string): void;
};
const Help = createContext<HelpContext | null>(null);
const inset = 12;

export function MetricHelpProvider({ children }: { children: ReactNode }) {
  const [active, setActive] = useState<OpenTip | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const tooltip = useRef<HTMLDivElement>(null);

  function show(tip: Tip, mode: 'hover' | 'focus' | 'pin') {
    window.clearTimeout(timer.current);
    setActive((current) => {
      if (mode === 'hover' && current?.mode === 'pinned') return current;
      if (current?.id === tip.id) {
        if (mode === 'pin' && current.mode === 'pinned') return null;
        if (mode === 'hover' && current.mode === 'focus') return current;
      }
      return { ...tip, mode: mode === 'pin' ? 'pinned' : mode };
    });
  }

  function hide(id: string) {
    setActive((current) => current?.id === id ? null : current);
  }

  function leave(id: string) {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setActive((current) => current?.id === id && current.mode === 'hover' ? null : current);
    }, 180);
  }

  useEffect(() => () => window.clearTimeout(timer.current), []);

  useLayoutEffect(() => {
    if (!active || !tooltip.current) return;
    const popup = tooltip.current;
    const { trigger } = active;
    function position() {
      const anchor = trigger.getBoundingClientRect();
      const box = popup.getBoundingClientRect();
      const left = anchor.left + (anchor.width - box.width) / 2;
      const top = anchor.bottom + box.height + inset + 6 <= window.innerHeight
        ? anchor.bottom + 6 : anchor.top - box.height - 6;
      popup.style.left = `${Math.max(inset, Math.min(left, window.innerWidth - box.width - inset))}px`;
      popup.style.top = `${Math.max(inset, Math.min(top, window.innerHeight - box.height - inset))}px`;
    }
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [active]);

  useEffect(() => {
    if (!active) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !active!.trigger.contains(event.target) && !tooltip.current?.contains(event.target)) {
        setActive(null);
      }
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') setActive(null);
    }
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape);
    };
  }, [active]);

  return (
    <Help.Provider value={{ active, show, hide, leave }}>
      {children}
      {active && createPortal(
        <div ref={tooltip} className="metric-tooltip" id={active.id} role="tooltip"
          onPointerEnter={() => window.clearTimeout(timer.current)}
          onPointerLeave={() => leave(active.id)}>
          {active.text}
        </div>, document.body,
      )}
    </Help.Provider>
  );
}

export function MetricHelp({ children, text }: { children: ReactNode; text: string }) {
  const id = useId();
  const context = useContext(Help);
  if (!context) throw new Error('MetricHelp requires a provider.');
  const { active, show, hide, leave } = context;
  const open = active?.id === id;

  return (
    <button className="metric-help" type="button" aria-describedby={open ? id : undefined} aria-expanded={open}
      onPointerEnter={(event) => {
        if (!event.pointerType || event.pointerType === 'mouse') {
          show({ id, text, trigger: event.currentTarget }, 'hover');
        }
      }}
      onPointerLeave={() => leave(id)}
      onFocus={(event) => show({ id, text, trigger: event.currentTarget }, 'focus')}
      onBlur={() => hide(id)}
      onClick={(event) => show({ id, text, trigger: event.currentTarget }, 'pin')}>
      <span>{children}</span><span className="info-mark" aria-hidden="true">i</span>
    </button>
  );
}
