import { useEffect } from 'react';
import { PulseLabPage } from '../pages/PulseLabPage';

export function PublicLab() {
  useEffect(() => {
    if (!['/', '/how-it-works', '/how-it-works/'].includes(window.location.pathname)) {
      window.history.replaceState(null, '', '/how-it-works');
    }
  }, []);

  return <PulseLabPage />;
}
