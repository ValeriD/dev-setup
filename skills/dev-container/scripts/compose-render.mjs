// Deterministic docker-compose.yml and devcontainer.json rendering for assembled
// Dev Containers (ADR-0006, ADR-0007, ADR-0008, ADR-0009).
import { sidecarDockerfileName } from './dockerfile-render.mjs';
import { ADDONS_PAT_ENV, CONFIG_HASH_LABEL, CREATED_FROM_LABEL, ENV_EXPRESSIONS_LABEL, envExpressionsHash } from './manifests.mjs';

function yamlScalar(value) {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  const s = String(value);
  // Quote strings that YAML parsers might misinterpret as booleans, nulls, numbers, comments, or flow syntax
  if (
    s === '' ||
    /^(true|false|yes|no|on|off|null|~)$/i.test(s) ||
    /^[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/.test(s) ||
    /^[\[\]{}&*!|>'"%@`,?#\s]|[\s:#]$|:\s|\n/.test(s)
  ) {
    return JSON.stringify(s);
  }
  return s;
}

function renderYamlBlock(obj, indent = 0) {
  const pad = ' '.repeat(indent);
  const lines = [];
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    if (val === null) {
      lines.push(`${pad}${key}:`);
    } else if (Array.isArray(val)) {
      if (val.length === 0) {
        lines.push(`${pad}${key}: []`);
      } else {
        lines.push(`${pad}${key}:`);
        for (const item of val) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const sub = renderYamlBlock(item, indent + 4);
            lines.push(`${pad}  - ${sub.trimStart()}`);
          } else {
            lines.push(`${pad}  - ${yamlScalar(item)}`);
          }
        }
      }
    } else if (typeof val === 'object') {
      if (Object.keys(val).length === 0) {
        lines.push(`${pad}${key}:`);
      } else {
        lines.push(`${pad}${key}:`);
        lines.push(renderYamlBlock(val, indent + 2));
      }
    } else {
      lines.push(`${pad}${key}: ${yamlScalar(val)}`);
    }
  }
  return lines.join('\n');
}

const configLabel = (hash) => (hash ? { labels: { [CONFIG_HASH_LABEL]: hash } } : {});

/** Render deterministic `.devcontainer/docker-compose.yml` from an assembly plan. */
export function renderComposeYaml(plan) {
  const services = {};
  const hasPrivate = Boolean(plan.hasPrivateAddons);

  services['egress-proxy'] = {
    image: plan.egressProxyImage,
    read_only: true,
    cap_drop: ['ALL'],
    security_opt: ['no-new-privileges:true'],
    networks: ['internal-net', 'egress-net'],
    volumes: ['./egress-proxy.json:/etc/egress-proxy/config.json:ro'],
    ...configLabel(plan.configHashes?.['egress-proxy']),
    ...(Object.keys(plan.egressProxyEnv).length > 0 ? { environment: plan.egressProxyEnv } : {}),
  };

  if (plan.hasGateway) {
    services['mcp-gateway'] = {
      image: plan.mcpGatewayImage,
      cap_drop: ['ALL'],
      security_opt: ['no-new-privileges:true'],
      networks: ['internal-net'],
      depends_on: {
        'egress-proxy': { condition: 'service_healthy' },
      },
      volumes: ['./mcp-gateway.json:/etc/mcp-gateway/config.json:ro'],
      ...configLabel(plan.configHashes?.['mcp-gateway']),
      environment: {
        HTTPS_PROXY: 'http://egress-proxy:3128',
        HTTP_PROXY: 'http://egress-proxy:3128',
        NO_PROXY: plan.gatewayNoProxy,
        ...(plan.gatewayEnv ?? {}),
      },
    };
  }

  for (const sc of plan.sidecars) {
    const { service, build, ...rest } = sc;
    services[service] = build
      // pull_policy build: `up` rebuilds (from cache) when the generated Dockerfile changes, and never pulls.
      ? { build: { context: '.', dockerfile: sidecarDockerfileName(service) }, pull_policy: 'build', ...rest }
      : rest;
  }

  const devVolumes = [
    '..:/workspace',
    '../.git/hooks:/workspace/.git/hooks:ro',
    '../.git/config:/workspace/.git/config:ro',
    '../.devcontainer:/workspace/.devcontainer:ro',
    '../.vscode:/workspace/.vscode:ro',
    ...plan.loginVolumes.map((v) => `${v.name}:${v.containerPath}`),
  ];

  services.dev = {
    build: {
      context: '.',
      dockerfile: 'Dockerfile',
      ...(hasPrivate ? { secrets: ['git_pat'] } : {}),
    },
    user: plan.toolchainUser,
    init: true,
    command: 'sleep infinity',
    cap_drop: ['ALL'],
    security_opt: ['no-new-privileges:true'],
    mem_limit: '8g',
    pids_limit: 2048,
    networks: ['internal-net'],
    depends_on: {
      'egress-proxy': { condition: 'service_healthy' },
    },
    environment: plan.devEnv,
    // Hashes `status` compares to detect a pending recreate: of the compose env expressions (never
    // values), and of the manifest and generated files.
    labels: {
      [ENV_EXPRESSIONS_LABEL]: envExpressionsHash(plan.devEnv, plan.egressProxyEnv),
      ...(plan.createdFrom ? { [CREATED_FROM_LABEL]: plan.createdFrom } : {}),
    },
    volumes: devVolumes,
  };

  const doc = {
    networks: {
      'internal-net': { internal: true },
      'egress-net': { internal: false },
    },
    services,
    ...(plan.loginVolumes.length > 0
      ? { volumes: Object.fromEntries(plan.loginVolumes.map((v) => [v.name, null])) }
      : {}),
    ...(hasPrivate
      ? {
          secrets: {
            git_pat: {
              environment: plan.addonsPatEnvVar ?? ADDONS_PAT_ENV,
            },
          },
        }
      : {}),
  };

  const header = [
    '# Generated by dev-container assemble (ADR-0006, ADR-0007, ADR-0008, ADR-0009).',
    '# Real Secrets live exclusively in egress-proxy (never in dev or sidecars).',
    '',
  ].join('\n');

  return `${header}${renderYamlBlock(doc)}\n`;
}

/** Render deterministic `.devcontainer/devcontainer.json` from an assembly plan. */
export function renderDevcontainerJson(plan) {
  const dc = {
    name: plan.toolchain,
    dockerComposeFile: 'docker-compose.yml',
    service: 'dev',
    workspaceFolder: '/workspace',
    remoteUser: plan.toolchainUser,
    shutdownAction: 'stopCompose',
    initializeCommand: 'test -d .git || git init -q; mkdir -p .git/hooks .vscode .devcontainer; touch .git/config',
    // Git identity and proxy-injected Secrets pass through compose `environment`; declared project Secrets are
    // `${localEnv:NAME}` references here, never values.
    remoteEnv: plan.remoteEnv ?? {},
  };
  return `${JSON.stringify(dc, null, 2)}\n`;
}
