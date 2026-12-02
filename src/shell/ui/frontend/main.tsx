import { createRoot } from 'react-dom/client';
import { installNavigation } from '../../../shared/frontend/navigation.js';
import { installSessionBinding } from '../../../shared/frontend/session-binding.js';
import { ShellApp } from './app.js';
import './shell.css';

const root = document.getElementById('root');
if (!root) throw new Error('Shell root element is missing');
installNavigation();
installSessionBinding();
createRoot(root).render(<ShellApp />);
