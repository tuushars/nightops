// Parse the signed millimetre value emitted by the station's display.
export function parseMeasurement(input) {
  const match = typeof input === 'string' && /^([+-]?\d{1,4}(?:\.\d{1,3})?)\s*mm$/i.exec(input.trim());
  if (!match) {
    return NaN;
  }
  return +match[1];
}
