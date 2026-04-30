/**
 * start-mock-api.ts — tiny Express entry point that starts MockOrchestratorAPI
 * on the configured port.
 *
 * Usage (no build step required with Node ≥ 22):
 *   node --experimental-strip-types --no-warnings agent/src/fixtures/mocks/start-mock-api.ts
 *
 * Port defaults to 3000; override with PORT environment variable.
 *
 * @package   AgentForge
 */

import { createMockOrchestratorAPI } from './mock-orchestrator-api.ts';

const PORT = parseInt(process.env.PORT ?? '3000', 10);

const { app } = createMockOrchestratorAPI();

app.listen(PORT, () => {
  console.log(`MockOrchestratorAPI listening on http://localhost:${PORT}`);
  console.log('  POST /chat              — SSE stream of OrchestratorEvents');
  console.log(`  GET  /briefing/:pid/:apptId — JSON FinalAnswer`);
});
