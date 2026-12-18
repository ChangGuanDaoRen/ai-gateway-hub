// Google Gemini via the official OpenAI-compatible endpoint. Only protocols
// advertised by the preset are supported; native Gemini generateContent is not
// emulated.
import { OpenAICompatibleProvider } from './openai-compatible.mjs';

export class GeminiProvider extends OpenAICompatibleProvider {
  async _fetchModels() {
    const models = await super._fetchModels();
    // The OpenAI-compatible endpoint normally returns bare IDs; some proxies
    // forward Gemini's native `models/<id>` spelling. Normalize only this
    // vendor prefix, never split arbitrary model IDs.
    return models.map((m) => ({
      ...m,
      id: this.vendor === 'google' && m.id.startsWith('models/') ? m.id.slice('models/'.length) : m.id,
    }));
  }
}
