import { createRoot } from 'react-dom/client';
import { AccountBoundary } from '../../../shared/frontend/account.js';
import { Dashboard } from './dashboard.js';
import { Users } from './users.js';
import './shell.css';

const root = document.getElementById('root');
if (!root) throw new Error('Shell root element is missing');
const isUsers = window.location.pathname.replace(/\/+$/, '') === '/users';
createRoot(root).render(<AccountBoundary permission={isUsers ? 'accounts:admin' : undefined}>
  {account => isUsers ? <Users /> : <Dashboard account={account} />}
</AccountBoundary>);
