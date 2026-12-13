import './style.css';
import { App } from './app.ts';
import { readParams, writeSeedToUrl } from './core/params.ts';

const container = document.getElementById('app');
if (!container) throw new Error('#app container missing');

const { params, seedWasProvided } = readParams(window.location.search);
// A world without an explicit seed gets a random one, written back to the URL
// so the address bar is always a shareable link to the current world.
if (!seedWasProvided) writeSeedToUrl(params.seed);

new App(container, params).start();
