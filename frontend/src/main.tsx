/// <reference types="vite/client" />
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';

const root = createRoot(document.getElementById('root')!);

if (import.meta.env.MODE === 'lab') {
  void import('./lab/PublicLab').then(({ PublicLab }) => root.render(<StrictMode><PublicLab /></StrictMode>));
} else {
  void import('./App').then(({ App }) => root.render(<StrictMode><App /></StrictMode>));
}
