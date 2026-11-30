import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './SimulatorApp';
import { AccountBoundary } from '../../../shared/frontend/account.js';
import { BuildingSiteBoundary } from '../../../shared/frontend/building-site.js';
import '../../../shared/frontend/building-site.css';
import './simulator.css';

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Simulator root element was not found.');
createRoot(rootElement).render(<AccountBoundary>
  {() => <BuildingSiteBoundary currentSite="control">{() =>
    <App showLegacyAccountNavigation={false} />}</BuildingSiteBoundary>}
</AccountBoundary>);
