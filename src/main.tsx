import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { installViewportController } from './lib/viewport';
import { installGlassPress } from './lib/glassPress';
import { applyTypographyPreferences, loadTypographyPreferences } from './lib/typography';

applyTypographyPreferences(loadTypographyPreferences());
installViewportController();
installGlassPress();

createRoot(document.getElementById('root')!).render(<App />);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  const sw = navigator.serviceWorker;
  const hadController = Boolean(sw.controller);
  let reloading = false;

  const safeReload = () => {
    if (reloading) return;
    const active = document.activeElement;
    const editing =
      active instanceof HTMLElement &&
      (active.isContentEditable || active.tagName === 'TEXTAREA' || active.tagName === 'INPUT');
    if (editing) {
      const onDone = () => {
        window.removeEventListener('focusout', onDone);
        if (!reloading) {
          reloading = true;
          window.location.reload();
        }
      };
      window.addEventListener('focusout', onDone, { once: true });
      return;
    }
    reloading = true;
    window.location.reload();
  };

  sw.addEventListener('controllerchange', () => {
    if (hadController) safeReload();
  });

  const checkForUpdate = () => {
    void sw.getRegistration().then((reg) => reg?.update()).catch(() => {});
  };
  checkForUpdate();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkForUpdate();
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) checkForUpdate();
  });
}

if (import.meta.env.DEV && new URLSearchParams(location.search).get('uiDiagnostics') === '1') {
  void import('./lib/uiDiagnostics').then(({ installUiDiagnostics }) => installUiDiagnostics());
}
