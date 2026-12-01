const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { mkdir, stat, writeFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { build } = require('esbuild');
const { version } = require('../package.json');

async function packageDot() {
  const project = resolve(__dirname, '..');
  const output = join(project, 'out', 'dot-package');
  const runtime = join(output, 'runtime');
  const archive = join(output, 'dot-server.tar.gz');
  await mkdir(runtime, { recursive: true });

  await build({
    entryPoints: [join(project, 'src', 'dot', 'server.ts')],
    outfile: join(runtime, 'server.cjs'),
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    bundle: true,
    define: { 'process.env.npm_package_version': JSON.stringify(version) },
    legalComments: 'eof',
  });
  await writeFile(join(runtime, 'manifest.json'), JSON.stringify({ name: 'mailmanager-dot', version }, null, 2) + '\n');
  execFileSync('tar', ['-czf', archive, '-C', runtime, 'server.cjs', 'manifest.json'], { windowsHide: true, stdio: 'inherit' });

  const digest = createHash('sha256');
  for await (const chunk of createReadStream(archive)) digest.update(chunk);
  const manifest = { version, sha256: digest.digest('hex'), size: (await stat(archive)).size };
  await writeFile(join(output, 'dot-server.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Packaged MailManager Dot ${version} (${manifest.size} bytes).`);
}

packageDot().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
