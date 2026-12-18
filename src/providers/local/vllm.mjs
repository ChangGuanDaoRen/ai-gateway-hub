// vLLM OpenAI-compatible server adapter (loopback only).
// Responses protocol is optional and must be enabled explicitly when the
// installed vLLM version supports /v1/responses.
import { LocalRuntimeBase } from './local-runtime-base.mjs';

export class VllmProvider extends LocalRuntimeBase {
  getCapabilities() {
    return {
      ...super.getCapabilities(),
      modelManagement: { list: true, info: false, load: false, unload: false, download: false },
    };
  }
}
