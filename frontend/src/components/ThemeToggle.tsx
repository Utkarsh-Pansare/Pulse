import { useEffect, useState } from 'react';

type Theme = 'light' | 'dark';
const query = '(prefers-color-scheme: dark)';

function storedTheme(): Theme | null {
  try {
    const theme = localStorage.getItem('pulse.theme');
    return theme === 'dark' || theme === 'light' ? theme : null;
  } catch {
    return null;
  }
}

export function ThemeToggle() {
  const [explicit, setExplicit] = useState(storedTheme);
  const [system, setSystem] = useState<Theme>(() => window.matchMedia?.(query).matches ? 'dark' : 'light');
  const theme = explicit ?? system;
  const next = theme === 'dark' ? 'light' : 'dark';

  useEffect(() => {
    const media = window.matchMedia?.(query);
    if (!media) return;
    const update = () => setSystem(media.matches ? 'dark' : 'light');
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  return (
    <button className="control compact theme-toggle" type="button" aria-label={`Switch to ${next} mode`} onClick={() => {
      document.documentElement.dataset.theme = next;
      setExplicit(next);
      try { localStorage.setItem('pulse.theme', next); } catch {}
    }}>
      <span aria-hidden="true">{next === 'light' ? '☀' : '☾'}</span> {next === 'light' ? 'Light' : 'Dark'} mode
    </button>
  );
}
