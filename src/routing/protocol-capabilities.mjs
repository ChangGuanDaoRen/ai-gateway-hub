export const PROTOCOLS = Object.freeze({
  CHAT: 'chat.completions',
  RESPONSES: 'responses',
  MESSAGES: 'messages',
});

export const PROTOCOL_PATHS = Object.freeze({
  '/v1/chat/completions': PROTOCOLS.CHAT,
  '/v1/responses': PROTOCOLS.RESPONSES,
  '/v1/messages': PROTOCOLS.MESSAGES,
});

export function normalizeProtocols(list) {
  if (!Array.isArray(list)) return [];
  const allowed = new Set(Object.values(PROTOCOLS));
  return [...new Set(list.filter((p) => allowed.has(p)))];
}
