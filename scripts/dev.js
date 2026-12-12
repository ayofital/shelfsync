'use strict';
// One command for local development: mock marketplaces + ShelfSync together.
const { spawn } = require('node:child_process');
const path = require('node:path');

const root = path.join(__dirname, '..');
const procs = [
  spawn(process.execPath, ['mock-marketplaces/server.js'], { cwd: root, stdio: 'inherit' }),
  spawn(process.execPath, ['src/server.js'], { cwd: root, stdio: 'inherit' }),
];
const stop = () => { procs.forEach((p) => p.kill('SIGTERM')); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
