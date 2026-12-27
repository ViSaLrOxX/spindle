import {total} from './sum.mjs';
await null;
const {label}=await import('./label.mjs');
document.querySelector('#m').textContent=label+total([2,3,4]);
document.body.setAttribute('data-done','1');
