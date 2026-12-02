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

if (import.meta.env.DEV && new URLSearchParams(location.search).get('uiDiagnostics') === '1') {
  void import('./lib/uiDiagnostics').then(({ installUiDiagnostics }) => installUiDiagnostics());
}
