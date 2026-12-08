// Cloudflare Workers entry point.
import { handleRequest } from "./mcp.js";

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  },
};
