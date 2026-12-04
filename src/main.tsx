import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { installViewportController } from './lib/viewport';
import { installGlassPress } from './lib/glassPress';
import { applyTypographyPreferences, loadTypographyPreferences } from './lib/typography';
import { installPWAInstallCapture } from './hooks/usePWAInstall';
import { PwaUpdateController, prepareForAppUpdate } from './lib/pwaUpdates';
import { persistLocalPageDrafts } from './lib/offlineSync';
import { PwaUpdateNotice } from './components/PwaUpdateNotice';

applyTypographyPreferences(loadTypographyPreferences());
installViewportController();
installGlassPress();
installPWAInstallCapture();

const updates = new PwaUpdateController({
  prepare: async () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await prepareForAppUpdate();
    await persistLocalPageDrafts();
  },
  reload: () => window.location.reload(),
});

createRoot(document.getElementById('root')!).render(<><App /><PwaUpdateNotice controller={updates} /></>);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  const sw = navigator.serviceWorker;
  let registered = false;
  let registering = false;
  const checkForUpdate = () => {
    if (document.visibilityState !== 'visible' || navigator.onLine === false) return;
    if (registered) void updates.check();
    else void registerServiceWorker();
  };
  const registerServiceWorker = async () => {
    if (registering) return;
    registering = true;
    try {
      const registration = await sw.register('/sw.js', { scope: '/', updateViaCache: 'none' });
      updates.connect(registration, sw);
      registered = true;
      try {
        const cache = await caches.open('mynotion-update-policy-v1');
        await cache.put(new URL('__prompt_ready__', registration.scope).href, new Response('1'));
      } catch { /* The update UI also works without the capability marker. */ }
      checkForUpdate();
    } catch { /* Retry registration on the next wake or interval. */ }
    finally { registering = false; }
  };
  checkForUpdate();
  document.addEventListener('visibilitychange', checkForUpdate);
  window.addEventListener('pageshow', checkForUpdate);
  window.addEventListener('focus', checkForUpdate);
  window.addEventListener('online', checkForUpdate);
  window.setInterval(checkForUpdate, 60_000);
}

if (import.meta.env.DEV && new URLSearchParams(location.search).get('uiDiagnostics') === '1') {
  void import('./lib/uiDiagnostics').then(({ installUiDiagnostics }) => installUiDiagnostics());
}

if (new URLSearchParams(location.search).get('perfDiagnostics') === '1') {
  void import('./lib/performanceDiagnostics').then(({ installPerformanceDiagnostics }) => installPerformanceDiagnostics());
}
