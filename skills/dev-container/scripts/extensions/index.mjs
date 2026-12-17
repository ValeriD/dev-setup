// Host-side Agent Extension library entry point.
export { schema, compileSchema, AGENTS, CAPABILITIES, ManifestError, describeEntry, checkPinnedRef, checkKindAgent, validateManifest, assertValidManifest } from './validate.mjs';
export { DEFAULT_GIT_BASE, repoUrl, fetchBySha, copyTree, pathInCheckout } from './fetch.mjs';
export { writeAtomic, normalizeWorldReadable } from './files.mjs';
export { loadManifest, skillName, mergeLayers, renderHostExtensions, renderBuildExtensions } from './install.mjs';
export {
  DEFAULT_MCP_GATEWAY_URL,
  gatewayMcpUrl,
  hasStdioMcp,
  renderMcpGatewayConfig,
  renderClaudeMcp,
  renderCodexMcp,
  withCodexMcpBlock,
  writeMcpConfig,
} from './mcp.mjs';
export { secretNames, secretDeclarers, renderSecretsList, CONTAINER_WIDE } from './secrets.mjs';
export { installClaude, externalSource } from './claude.mjs';
