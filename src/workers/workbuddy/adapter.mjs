export const workbuddyAdapter = {
  id: 'workbuddy',
  displayName: 'WorkBuddy',
  healthPath: '/health',
  modelsPath: '/v1/models',
  panelEntry: '/',
  apiKeyEnv: 'API_KEY',
  apiProtocols: ['chat.completions', 'responses', 'messages'],
  admin: { injectPrefixShim: true, rewriteCookies: true, rewriteLocation: true },
  defaultEnv: { PYTHONDONTWRITEBYTECODE: '1' },
};
