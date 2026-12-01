const { copyFileSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const input = process.argv[2] ?? '';
let origin;
if (process.argv.length === 3 && /^https:\/\/[^\\/?#@\s]+\/?$/i.test(input)) {
  try {
    origin = new URL(input).origin;
  } catch {
    // The usage message stays independent of the rejected input.
  }
}
if (!origin || origin === 'null') {
  console.error('用法：node scripts/configure-dot-plugin.cjs https://服务域名');
  process.exitCode = 1;
} else {
  const root = join(__dirname, '..');
  const source = join(root, 'dot-plugin');
  const output = join(root, 'out', 'dot-plugin');
  const skill = join('skills', 'mailmanager-dot');
  const url = origin + '/mcp';
  mkdirSync(join(output, skill), { recursive: true });
  copyFileSync(join(source, 'plugin.json'), join(output, 'plugin.json'));
  copyFileSync(join(source, skill, 'SKILL.md'), join(output, skill, 'SKILL.md'));
  writeFileSync(join(output, 'mcp.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: {
      'mailmanager-dot': {
        type: 'streamable-http',
        url,
        extensions: {
          'com.openai': { auth: { type: 'oauth', resource: url, baseScopes: ['mail.read'] } },
        },
      },
    },
  }, null, 2) + '\n');
  console.log('已生成 out/dot-plugin/。');
}
