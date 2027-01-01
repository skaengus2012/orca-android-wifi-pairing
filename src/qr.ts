// A QR encoder for one size only: version 3 (29x29), error correction L, byte mode, mask 0.
// It holds 53 bytes, which the pairing text always fits, so none of the size tables are needed.
const SIZE = 29
const DATA_BYTES = 55
const EC_BYTES = 15
export const MAX_BYTES = 53
/** Level L with mask 0, with its error correction, as the QR standard lists it. */
const FORMAT = 0b111011111000100

function multiply(a: number, b: number): number {
  let product = 0
  for (let bit = 7; bit >= 0; bit--) {
    product = (product << 1) ^ ((product >> 7) * 0x11d)
    product ^= ((b >> bit) & 1) * a
  }
  return product
}

function errorCorrection(data: number[]): number[] {
  const generator = [...Array(EC_BYTES - 1).fill(0), 1] as number[]
  let root = 1
  for (let i = 0; i < EC_BYTES; i++) {
    for (let j = 0; j < EC_BYTES; j++) {
      generator[j] = multiply(generator[j], root) ^ (generator[j + 1] ?? 0)
    }
    root = multiply(root, 2)
  }
  const rest = Array(EC_BYTES).fill(0) as number[]
  for (const byte of data) {
    const factor = byte ^ rest.shift()!
    rest.push(0)
    for (let i = 0; i < EC_BYTES; i++) rest[i] ^= multiply(generator[i], factor)
  }
  return rest
}

/** The dark modules, by row and column. */
export function qrModules(text: string): boolean[][] {
  const bytes = [...new TextEncoder().encode(text)]
  if (bytes.length > MAX_BYTES) throw new Error('Too long for this QR code')
  // Mode 0100, an 8-bit length, the bytes and a 0000 terminator: always whole bytes.
  const nibbles = [4, bytes.length >> 4, bytes.length & 15, ...bytes.flatMap((b) => [b >> 4, b & 15]), 0]
  const data: number[] = []
  for (let i = 0; i < nibbles.length; i += 2) data.push((nibbles[i] << 4) | nibbles[i + 1])
  for (let pad = 0xec; data.length < DATA_BYTES; pad ^= 0xec ^ 0x11) data.push(pad)
  const codewords = [...data, ...errorCorrection(data)]

  const grid: (boolean | undefined)[][] = Array.from({ length: SIZE }, () => Array(SIZE).fill(undefined))
  const put = (x: number, y: number, dark: boolean) => {
    if (x >= 0 && y >= 0 && x < SIZE && y < SIZE) grid[y][x] = dark
  }
  for (let i = 0; i < SIZE; i++) {
    put(6, i, i % 2 === 0)
    put(i, 6, i % 2 === 0)
  }
  const square = (cx: number, cy: number, radius: number, light: number[]) => {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        put(cx + dx, cy + dy, !light.includes(Math.max(Math.abs(dx), Math.abs(dy))))
      }
    }
  }
  square(3, 3, 4, [2, 4])
  square(SIZE - 4, 3, 4, [2, 4])
  square(3, SIZE - 4, 4, [2, 4])
  square(22, 22, 2, [1])

  const format = (i: number) => ((FORMAT >> i) & 1) === 1
  for (let i = 0; i < 15; i++) {
    if (i < 6) put(8, i, format(i))
    else if (i < 8) put(8, i + 1, format(i))
    else if (i === 8) put(7, 8, format(i))
    else put(14 - i, 8, format(i))
    if (i < 8) put(SIZE - 1 - i, 8, format(i))
    else put(8, SIZE - 15 + i, format(i))
  }
  put(8, SIZE - 8, true)

  let bit = 0
  let up = true
  for (let right = SIZE - 1; right > 0; right -= 2) {
    if (right === 6) right--
    for (let i = 0; i < SIZE; i++) {
      const y = up ? SIZE - 1 - i : i
      for (const x of [right, right - 1]) {
        if (grid[y][x] !== undefined) continue
        const dark = (((codewords[bit >> 3] ?? 0) >> (7 - (bit & 7))) & 1) === 1
        bit++
        grid[y][x] = dark !== ((x + y) % 2 === 0)
      }
    }
    up = !up
  }
  return grid as boolean[][]
}

/** The dark modules as SVG path data, one unit per module, inside a quiet zone of four. */
export function qrPath(text: string): { size: number; path: string } {
  let path = ''
  qrModules(text).forEach((row, y) =>
    row.forEach((dark, x) => {
      if (dark) path += `M${x + 4} ${y + 4}h1v1h-1z`
    })
  )
  return { size: SIZE + 8, path }
}
