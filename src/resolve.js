/**
 * resolve.js — shared endpoint resolution for the example scripts.
 *
 * Order of preference:
 *   1. DW_CDP env var        — explicit endpoint, skip discovery
 *   2. DW_SSH env var        — discover on a remote host, auto-tunnel
 *   3. local discovery       — DonutBrowser on this machine
 */
const { endpointFor } = require('./discover');

async function resolveEndpoint(profileName = process.env.DW_PROFILE || null) {
  if (process.env.DW_CDP) return process.env.DW_CDP;
  const prof = await endpointFor(profileName, {
    ssh: process.env.DW_SSH || undefined,
  });
  console.error(`# profile "${prof.name}" @ ${prof.endpoint}`);
  return prof.endpoint;
}

module.exports = { resolveEndpoint };
