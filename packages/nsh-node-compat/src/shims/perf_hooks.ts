const perfOrigin = Date.now();
export const performance = globalThis.performance ?? {
  timeOrigin: perfOrigin,
  now: () => Date.now() - perfOrigin,
};
export default { performance };
