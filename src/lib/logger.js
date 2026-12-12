'use strict';
// Tiny structured logger: one JSON object per line, easy to grep or ship to a
// log service. Swap for pino in a bigger project.
const levels = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const current = () => levels[process.env.LOG_LEVEL || 'info'] ?? 20;

function log(level, msg, fields = {}) {
  if (levels[level] < current()) return;
  const line = { t: new Date().toISOString(), level, msg, ...fields };
  if (fields.err instanceof Error) line.err = { message: fields.err.message, name: fields.err.name };
  (level === 'error' ? process.stderr : process.stdout).write(JSON.stringify(line) + '\n');
}

module.exports = {
  debug: (m, f) => log('debug', m, f),
  info: (m, f) => log('info', m, f),
  warn: (m, f) => log('warn', m, f),
  error: (m, f) => log('error', m, f),
};
