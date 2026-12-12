#!/usr/bin/env node
import { initSecurityFiles } from '../lib/auth.mjs';
import { runDaemon } from '../lib/delivery.mjs';

initSecurityFiles();
runDaemon().catch((err) => {
  process.stderr.write(`[agy-peers-daemon] fatal: ${err?.message || err}\n`);
  process.exit(1);
});
