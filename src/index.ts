import { resolve } from 'node:path';
import { loadConfig } from './config.js';
import { takeInstanceLock } from './util/instanceLock.js';
import { startDailyBackups } from './db/backup.js';
import { openDb, sqliteOf } from './db/client.js';
import { EventBot } from './discord/bot.js';
import { log } from './util/log.js';
import { buildServer } from './web/server.js';

const config = loadConfig();
const other = takeInstanceLock(config.databasePath);
if (other) {
  log.error(
    `Another copy of the bot is already running (process ${other.otherPid}). Two copies answer every button with ` +
      `different settings. Close the other one (an old "npm run dev" window, or: deploy\\windows\\bot.ps1 stop), then start again. ` +
      `If you're sure nothing else is running, delete ${other.lockFile}.`,
  );
  process.exit(1);
}
log.info(`Using ${resolve('.env')}${config.websiteUrl ? `, website links point to ${config.websiteUrl}` : ''}`);
const db = openDb(config.databasePath);
const bot = new EventBot(config, db);
const stopBackups = startDailyBackups(sqliteOf(db), config.databasePath);

async function shutdown(signal: string) {
  log.info(`${signal} received, shutting down`);
  stopBackups();
  await bot.stop().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => log.error('Unhandled rejection', e));

await bot.start();

if (config.web) {
  const app = await buildServer({ config, ...bot.services, actions: bot.actions, directory: bot.directory });
  await app.listen({ port: config.web.port, host: config.web.host });
  log.info(`Settings website on port ${config.web.port} (${config.websiteUrl})`);
} else {
  log.info('Settings website is off (set WEBSITE_URL, DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, SESSION_SECRET to turn it on)');
}
