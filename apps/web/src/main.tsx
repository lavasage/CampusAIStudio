import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { COPY } from '@campus-ai/shared';
import './index.css';
import { App } from './App.js';

document.title = COPY.brand.documentTitle;
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
