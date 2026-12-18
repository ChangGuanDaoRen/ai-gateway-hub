// llama.cpp HTTP server adapter (loopback only). Responses / Anthropic Messages
// passthrough are optional and only advertised when explicitly enabled in the
// provider protocols after confirming the installed server supports them.
import { LocalRuntimeBase } from './local-runtime-base.mjs';

export class LlamaCppProvider extends LocalRuntimeBase {
  getCapabilities() {
    return {
      ...super.getCapabilities(),
      modelManagement: { list: true, info: false, load: false, unload: false, download: false },
    };
  }
}
