#!/usr/bin/env node
import { initSecurityFiles } from '../lib/auth.mjs';
import { startMcpStdioServer } from '../lib/mcp-server.mjs';

initSecurityFiles();
startMcpStdioServer();
