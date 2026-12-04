// Version 1: fixed 20-byte BLE frame, little-endian; matches esp32_cellguard.ino.
export function decodeCellGuardPacket(value: DataView) {
  if (value.byteLength !== 20 || value.getUint8(0) !== 0x43 ||
      value.getUint8(1) !== 0x47 || value.getUint8(2) !== 1) return null;
  const flags = value.getUint8(3);
  if (flags & ~3) return null;
  return {
    isSimulated: Boolean(flags & 1),
    voltage: value.getInt16(4, true) / 1000,
    current: value.getInt32(6, true) / 1000000,
    temperature: flags & 2 ? value.getInt16(10, true) / 100 : Number.NaN,
    power: value.getUint32(12, true) / 1000000,
    sequence: value.getUint32(16, true),
  };
}
