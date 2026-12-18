// Thin HTTP server factory wrapper (the actual server is owned by Gateway so
// there is exactly one listener in the process).
import http from 'node:http';
import { handleRequest } from './router.mjs';

export function createGatewayHttpServer(app) {
  return http.createServer((req, res) => handleRequest(app, req, res));
}
