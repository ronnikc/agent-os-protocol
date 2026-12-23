// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './styles.css';
import { App } from './App';
import { pairOperatorFromDesktopFragment } from './api';
import { OperatorPairPage, isOperatorPairRoute } from './isolation/OperatorPairing';

if (!isOperatorPairRoute(window.location.pathname)) {
  void pairOperatorFromDesktopFragment();
}

const container = document.getElementById('root');
if (!container) {
  throw new Error('Workbench root container (#root) not found.');
}

createRoot(container).render(
  <StrictMode>{isOperatorPairRoute(window.location.pathname) ? <OperatorPairPage /> : <App />}</StrictMode>,
);
