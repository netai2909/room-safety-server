const { createApp } = require('../src/server');

let appPromise = null;

module.exports = async (req, res) => {
  if (!appPromise) {
    appPromise = createApp().catch((err) => {
      appPromise = null;
      throw err;
    });
  }
  const instance = await appPromise;
  return instance.app(req, res);
};
