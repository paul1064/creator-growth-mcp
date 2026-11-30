#!/usr/bin/env node
import { runCli } from '../src/cli.mjs';

runCli().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
