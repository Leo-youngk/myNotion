import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { installViewportController } from './lib/viewport';
import { installGlassPress } from './lib/glassPress';
import { applyTypographyPreferences, loadTypographyPreferences } from './lib/typography';
import { installPWAInstallCapture } from './hooks/usePWAInstall';

applyTypographyPreferences(loadTypographyPreferences());
installViewportController();
installGlassPress();
installPWAInstallCapture();

createRoot(document.getElementById('root')!).render(<App />);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  const sw = navigator.serviceWorker;
  const hadController = Boolean(sw.controller);
  let reloading = false;

  const isEditing = () => {
    const active = document.activeElement;
    return (
      active instanceof HTMLElement &&
      (active.isContentEditable || active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')
    );
  };

  const safeReload = () => {
    if (reloading) return;
    if (isEditing()) {
      const onDone = () => {
        // Wait a tick so moving focus from one form field to another doesn't wipe an active form.
        window.setTimeout(() => {
          if (reloading) return;
          if (isEditing()) {
            window.addEventListener('focusout', onDone, { once: true });
            return;
          }
          reloading = true;
          window.location.reload();
        }, 60);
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
