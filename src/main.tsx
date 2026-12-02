import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { installGlassPress } from './lib/glassPress';

installGlassPress();

createRoot(document.getElementById('root')!).render(<App />);
