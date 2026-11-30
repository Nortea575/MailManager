module.exports = {
  packagerConfig: {
    asar: true,
    ignore: (file) =>
      file !== '' &&
      file !== '/package.json' &&
      file !== '/dist' &&
      !file.startsWith('/dist/') &&
      file !== '/node_modules' &&
      !file.startsWith('/node_modules/'),
  },
};
