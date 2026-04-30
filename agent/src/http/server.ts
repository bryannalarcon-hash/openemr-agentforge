/**
 * HTTP API entry point — AgentForge Clinical Co-Pilot agent service.
 *
 * STUB: This file is a placeholder so the Dockerfile has a valid entry point
 * while S11 (HTTP API subsystem) is in progress. S11 will replace this with
 * the full Express/Fastify server implementing the agent REST API.
 *
 * When S11 ships:
 *  1. Replace this file with the real server implementation.
 *  2. Update Dockerfile.agent if the compiled output path changes.
 *  3. Remove this stub notice.
 *
 * Until then, this starts a minimal HTTP server that returns 200 on /health
 * and /ready so Railway health checks pass, and 503 on all other routes with
 * a "not yet implemented" message.
 */

import http from 'node:http';

const PORT = parseInt(process.env['PORT'] ?? '3000', 10);

const server = http.createServer((req, res) => {
    const url = req.url ?? '/';

    if (url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', stub: true }));
        return;
    }

    if (url === '/ready') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ready', stub: true }));
        return;
    }

    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(
        JSON.stringify({
            error: 'not_implemented',
            message: 'Agent HTTP API (S11) is not yet deployed. This is the stub entry point.',
        }),
    );
});

server.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ level: 'info', msg: 'agent stub server listening', port: PORT, stub: true }));
});
