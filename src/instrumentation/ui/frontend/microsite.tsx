import { ThemeProvider, createTheme } from '@mui/material/styles';
import Dashboard from './Dashboard.js';
import { setEmbeddedApiBase } from './api-path.js';
import { BuildingSiteBoundary } from '../../../shared/frontend/building-site.js';
import { createMicrositeMount, MICROSITE_CONTRACT_VERSION } from '../../../shared/frontend/microsite-contract.js';
import '../../../shared/frontend/building-site.css';
import './base.css';
import './styles.css';

const theme = createTheme({
  typography: { fontFamily: '"DM Sans", "Segoe UI", sans-serif' },
  palette: { background: { default: '#f5f7fb', paper: '#fff' }, text: { primary: '#17243a' } }
});

export const contractVersion = MICROSITE_CONTRACT_VERSION;
export const mount = createMicrositeMount('instrumentation', '/instrumentation/dist/microsite.css',
  ({ onHeaderSlot }) => <ThemeProvider theme={theme}><BuildingSiteBoundary currentSite="instrumentation" embedded onHeaderSlot={onHeaderSlot}>{() =>
    <Dashboard embedded showLegacyAccountNavigation={false} />}</BuildingSiteBoundary></ThemeProvider>, setEmbeddedApiBase);
