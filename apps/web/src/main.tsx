import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/albert-sans';
import './index.css';
import App from './App';
import { followSystemTheme } from './theme';

followSystemTheme();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
