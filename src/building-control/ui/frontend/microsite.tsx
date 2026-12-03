import { App } from './SimulatorApp.js';
import { setEmbeddedApiBase } from './shared/api-path.js';
import { BuildingSiteBoundary } from '../../../shared/frontend/building-site.js';
import { createMicrositeMount, MICROSITE_CONTRACT_VERSION } from '../../../shared/frontend/microsite-contract.js';
import '../../../shared/frontend/building-site.css';
import './simulator.css';

export const contractVersion = MICROSITE_CONTRACT_VERSION;
export const mount = createMicrositeMount('control', '/building-control/dist/microsite.css',
  ({ onHeaderSlot }) => <BuildingSiteBoundary currentSite="control" embedded onHeaderSlot={onHeaderSlot}>{() =>
    <App embedded showLegacyAccountNavigation={false} />}</BuildingSiteBoundary>, setEmbeddedApiBase);
