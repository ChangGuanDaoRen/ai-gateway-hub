export const codeartsAdapter = {
  id: 'codearts',
  displayName: 'CodeArts',
  healthPath: '/healthz',
  modelsPath: '/v1/models',
  panelEntry: '/',
  apiKeyEnv: 'CA2A_API_KEY',
  apiProtocols: ['chat.completions'],
  admin: { injectPrefixShim: false, rewriteCookies: true, rewriteLocation: true },
};
