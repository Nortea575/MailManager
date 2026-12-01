const { writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { publish } = require('./electron-builder.config.cjs');
const { name } = require('./package.json');

module.exports = {
  packagerConfig: {
    asar: true,
    extraResource: ['out/dot-package/dot-server.tar.gz', 'out/dot-package/dot-server.json'],
    ignore: (file) =>
      file !== '' &&
      file !== '/package.json' &&
      file !== '/dist' &&
      !file.startsWith('/dist/') &&
      file !== '/node_modules' &&
      !file.startsWith('/node_modules/'),
  },
  hooks: {
    // The prepackaged NSIS build skips electron-builder's afterPack feed generation.
    postPackage: async (_config, { platform, outputPaths }) => {
      if (platform !== 'win32') return;
      const feed = { ...publish, updaterCacheDirName: `${name}-updater` };
      await Promise.all(outputPaths.map((path) => writeFile(
        join(path, 'resources', 'app-update.yml'),
        JSON.stringify(feed, null, 2) + '\n',
      )));
    },
  },
};
