import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { applyBrandVisuals, loadBrandConfig, resolveBrandTitle } from './brand.js';
import './index.css';
import { App } from './App.js';

const initialBrand = loadBrandConfig();
applyBrandVisuals(initialBrand);
document.title = resolveBrandTitle(initialBrand);
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
