const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** `atob`, which React Native has from 0.74: base64 with or without its padding, to one character for each byte. */
export function decodeBase64(base64: string): string {
  let out = '';
  let bits = 0;
  let held = 0;
  for (const digit of base64.replace(/=+$/, '')) {
    const value = DIGITS.indexOf(digit);
    if (value < 0) throw new Error('Not base64.');
    held = ((held << 6) | value) & 0xfff;
    bits += 6;
    if (bits < 8) continue;
    bits -= 8;
    out += String.fromCharCode((held >> bits) & 0xff);
  }
  return out;
}
