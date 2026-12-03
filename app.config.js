module.exports = ({ config }) => {
  const sampleGroupId = process.env.SHOPX_CAMERA_KIT_SAMPLE_GROUP_ID?.trim();
  if (!sampleGroupId) return config;

  return { ...config, extra: { ...config.extra, cameraKitSampleGroupId: sampleGroupId } };
};
