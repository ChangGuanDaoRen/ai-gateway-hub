export const testAdapter = {
  id: 'test',
  displayName: 'Test Worker',
  healthPath: '/health',
  modelsPath: '/v1/models',
  panelEntry: '/',
  apiKeyEnv: 'API_KEY',
  apiProtocols: ['chat.completions', 'responses', 'messages'],
  admin: { injectPrefixShim: true, rewriteCookies: true, rewriteLocation: true },
};
