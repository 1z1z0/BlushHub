// qrCode.ts encodes bounded UTF-8 payment URIs into ISO/IEC 18004 QR Code
// matrices and SVG path strings locally without network requests or HTML
// injection. The underlying Reed-Solomon and matrix layout implementation is
// adapted from Project Nayuki's MIT-licensed TypeScript QR Code generator.

/*
 * QR Code generator library (TypeScript)
 *
 * Copyright (c) Project Nayuki. (MIT License)
 * https://www.nayuki.io/page/qr-code-generator-library
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of
 * this software and associated documentation files (the "Software"), to deal in
 * the Software without restriction, including without limitation the rights to
 * use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 * the Software, and to permit persons to whom the Software is furnished to do so,
 * subject to the following conditions:
 * - The above copyright notice and this permission notice shall be included in
 *   all copies or substantial portions of the Software.
 * - The Software is provided "as is", without warranty of any kind, express or
 *   implied, including but not limited to the warranties of merchantability,
 *   fitness for a particular purpose and noninfringement. In no event shall the
 *   authors or copyright holders be liable for any claim, damages or other
 *   liability, whether in an action of contract, tort or otherwise, arising from,
 *   out of or in connection with the Software or the use or other dealings in the
 *   Software.
 */

// Maximum UTF-16 length accepted for local QR generation, aligned with payment URI bounds.
const maxQrInputChars = 2048

// Quiet zone width in modules required by ISO/IEC 18004 for reliable scanning.
const qrQuietModules = 4

type BitBuffer = number[]

/** QrEcc defines one ISO/IEC 18004 error-correction level and its format bits. */
class QrEcc {
  readonly ordinal: number // Table index (0..3)
  readonly formatBits: number // Two-bit format indicator

  static readonly LOW = new QrEcc(0, 1)
  static readonly MEDIUM = new QrEcc(1, 0)
  static readonly QUARTILE = new QrEcc(2, 3)
  static readonly HIGH = new QrEcc(3, 2)

  private constructor(ordinal: number, formatBits: number) {
    this.ordinal = ordinal
    this.formatBits = formatBits
  }
}

/** QrMode describes one QR segment encoding mode and its character-count widths. */
class QrMode {
  readonly modeBits: number // Four-bit mode indicator
  readonly numBitsCharCount: readonly [number, number, number] // Widths for versions 1-9, 10-26, 27-40

  static readonly NUMERIC = new QrMode(0x1, [10, 12, 14])
  static readonly ALPHANUMERIC = new QrMode(0x2, [9, 11, 13])
  static readonly BYTE = new QrMode(0x4, [8, 16, 16])

  private constructor(modeBits: number, numBitsCharCount: readonly [number, number, number]) {
    this.modeBits = modeBits
    this.numBitsCharCount = numBitsCharCount
  }

  /** numCharCountBits returns the bit width of the segment length field for one version. */
  numCharCountBits(ver: number): number {
    return this.numBitsCharCount[Math.floor((ver + 7) / 17)]
  }
}

/** appendBits appends the lowest len bits of val to bb in big-endian order. */
function appendBits(val: number, len: number, bb: BitBuffer): void {
  if (len < 0 || len > 31 || val >>> len !== 0) throw new RangeError('Value out of range')
  for (let i = len - 1; i >= 0; i--) bb.push((val >>> i) & 1)
}

/** getBit reports whether bit i of integer x is set. */
function getBit(x: number, i: number): boolean {
  return ((x >>> i) & 1) !== 0
}

/** QrSegment stores one immutable encoded data segment for a QR symbol. */
class QrSegment {
  readonly mode: QrMode // Segment encoding mode
  readonly numChars: number // Character or byte count in this segment
  private readonly bitData: readonly number[] // Encoded payload bits

  private static readonly NUMERIC_REGEX = /^[0-9]*$/
  private static readonly ALPHANUMERIC_REGEX = /^[A-Z0-9 $%*+./:-]*$/
  private static readonly ALPHANUMERIC_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'

  constructor(mode: QrMode, numChars: number, bitData: readonly number[]) {
    if (numChars < 0) throw new RangeError('Invalid argument')
    this.mode = mode
    this.numChars = numChars
    this.bitData = bitData.slice()
  }

  /** getData returns a defensive copy of the segment bit payload. */
  getData(): number[] {
    return this.bitData.slice()
  }

  /** makeBytes encodes raw UTF-8 bytes as a byte-mode segment. */
  static makeBytes(data: readonly number[]): QrSegment {
    const bb: BitBuffer = []
    for (const b of data) appendBits(b, 8, bb)
    return new QrSegment(QrMode.BYTE, data.length, bb)
  }

  /** makeNumeric encodes decimal digits in compact numeric mode. */
  static makeNumeric(digits: string): QrSegment {
    const bb: BitBuffer = []
    for (let i = 0; i < digits.length;) {
      const n = Math.min(digits.length - i, 3)
      appendBits(Number.parseInt(digits.substring(i, i + n), 10), n * 3 + 1, bb)
      i += n
    }
    return new QrSegment(QrMode.NUMERIC, digits.length, bb)
  }

  /** makeAlphanumeric encodes uppercase alphanumeric strings in 11-bit pairs. */
  static makeAlphanumeric(text: string): QrSegment {
    const bb: BitBuffer = []
    let i = 0
    for (; i + 2 <= text.length; i += 2) {
      const temp = QrSegment.ALPHANUMERIC_CHARSET.indexOf(text.charAt(i)) * 45 +
        QrSegment.ALPHANUMERIC_CHARSET.indexOf(text.charAt(i + 1))
      appendBits(temp, 11, bb)
    }
    if (i < text.length) appendBits(QrSegment.ALPHANUMERIC_CHARSET.indexOf(text.charAt(i)), 6, bb)
    return new QrSegment(QrMode.ALPHANUMERIC, text.length, bb)
  }

  /** makeSegments picks the smallest valid QR segment mode for a Unicode string. */
  static makeSegments(text: string): QrSegment[] {
    if (text === '') return []
    if (QrSegment.NUMERIC_REGEX.test(text)) return [QrSegment.makeNumeric(text)]
    if (QrSegment.ALPHANUMERIC_REGEX.test(text)) return [QrSegment.makeAlphanumeric(text)]
    return [QrSegment.makeBytes(Array.from(new TextEncoder().encode(text)))]
  }

  /** getTotalBits computes total encoded bit length for segs at one QR version. */
  static getTotalBits(segs: readonly QrSegment[], version: number): number {
    let result = 0
    for (const seg of segs) {
      const ccbits = seg.mode.numCharCountBits(version)
      if (seg.numChars >= (1 << ccbits)) return Infinity
      result += 4 + ccbits + seg.bitData.length
    }
    return result
  }
}

/** QrMatrix constructs one immutable ISO/IEC 18004 Model 2 QR symbol. */
class QrMatrix {
  readonly version: number // Symbol version 1..40
  readonly size: number // Side length in modules (version * 4 + 17)
  readonly errorCorrectionLevel: QrEcc // Final error correction level
  private readonly modules: boolean[][] = [] // Dark/light module grid
  private isFunction: boolean[][] = [] // Temporary function-pattern mask

  private static readonly MIN_VERSION = 1
  private static readonly MAX_VERSION = 40
  private static readonly PENALTY_N1 = 3
  private static readonly PENALTY_N2 = 3
  private static readonly PENALTY_N3 = 40
  private static readonly PENALTY_N4 = 10

  private static readonly ECC_CODEWORDS_PER_BLOCK: readonly (readonly number[])[] = [
    [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
    [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  ]

  private static readonly NUM_ERROR_CORRECTION_BLOCKS: readonly (readonly number[])[] = [
    [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
    [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
    [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
    [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
  ]

  /** encodeText encodes a UTF-8 string into the smallest QR matrix meeting ecl. */
  static encodeText(text: string, ecl: QrEcc): QrMatrix {
    const segs = QrSegment.makeSegments(text)
    let version = QrMatrix.MIN_VERSION
    let dataUsedBits = 0
    for (;; version++) {
      const dataCapacityBits = QrMatrix.getNumDataCodewords(version, ecl) * 8
      const usedBits = QrSegment.getTotalBits(segs, version)
      if (usedBits <= dataCapacityBits) {
        dataUsedBits = usedBits
        break
      }
      if (version >= QrMatrix.MAX_VERSION) throw new RangeError('Data too long')
    }
    let chosenEcl = ecl
    for (const candidate of [QrEcc.MEDIUM, QrEcc.QUARTILE, QrEcc.HIGH]) {
      if (dataUsedBits <= QrMatrix.getNumDataCodewords(version, candidate) * 8) {
        chosenEcl = candidate
      }
    }
    const bb: BitBuffer = []
    for (const seg of segs) {
      appendBits(seg.mode.modeBits, 4, bb)
      appendBits(seg.numChars, seg.mode.numCharCountBits(version), bb)
      for (const b of seg.getData()) bb.push(b)
    }
    const dataCapacityBits = QrMatrix.getNumDataCodewords(version, chosenEcl) * 8
    appendBits(0, Math.min(4, dataCapacityBits - bb.length), bb)
    appendBits(0, (8 - (bb.length % 8)) % 8, bb)
    for (let padByte = 0xEC; bb.length < dataCapacityBits; padByte ^= 0xEC ^ 0x11) {
      appendBits(padByte, 8, bb)
    }
    const dataCodewords: number[] = new Array<number>(bb.length / 8).fill(0)
    bb.forEach((b, i) => { dataCodewords[i >>> 3] |= b << (7 - (i & 7)) })
    return new QrMatrix(version, chosenEcl, dataCodewords)
  }

  private constructor(version: number, errorCorrectionLevel: QrEcc, dataCodewords: readonly number[]) {
    this.version = version
    this.errorCorrectionLevel = errorCorrectionLevel
    this.size = version * 4 + 17
    const emptyRow = new Array<boolean>(this.size).fill(false)
    for (let i = 0; i < this.size; i++) {
      this.modules.push(emptyRow.slice())
      this.isFunction.push(emptyRow.slice())
    }
    this.drawFunctionPatterns()
    const allCodewords = this.addEccAndInterleave(dataCodewords)
    this.drawCodewords(allCodewords)
    let bestMask = 0
    let minPenalty = Number.POSITIVE_INFINITY
    for (let i = 0; i < 8; i++) {
      this.applyMask(i)
      this.drawFormatBits(i)
      const penalty = this.getPenaltyScore()
      if (penalty < minPenalty) {
        bestMask = i
        minPenalty = penalty
      }
      this.applyMask(i)
    }
    this.applyMask(bestMask)
    this.drawFormatBits(bestMask)
    this.isFunction = []
  }

  /** getModule returns true when module (x, y) is dark. */
  getModule(x: number, y: number): boolean {
    return 0 <= x && x < this.size && 0 <= y && y < this.size && this.modules[y][x]
  }

  private setFunctionModule(x: number, y: number, isDark: boolean): void {
    this.modules[y][x] = isDark
    this.isFunction[y][x] = true
  }

  private drawFunctionPatterns(): void {
    for (let i = 0; i < this.size; i++) {
      this.setFunctionModule(6, i, i % 2 === 0)
      this.setFunctionModule(i, 6, i % 2 === 0)
    }
    this.drawFinderPattern(3, 3)
    this.drawFinderPattern(this.size - 4, 3)
    this.drawFinderPattern(3, this.size - 4)
    const alignPos = this.getAlignmentPatternPositions()
    alignPos.forEach((x, i) => {
      alignPos.forEach((y, j) => {
        if (!((i === 0 && j === 0) || (i === 0 && j === alignPos.length - 1) || (i === alignPos.length - 1 && j === 0))) {
          this.drawAlignmentPattern(x, y)
        }
      })
    })
    this.drawFormatBits(0)
    this.drawVersion()
  }

  private drawFormatBits(mask: number): void {
    const data = (this.errorCorrectionLevel.formatBits << 3) | mask
    let rem = data
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const bits = ((data << 10) | rem) ^ 0x5412
    for (let i = 0; i <= 5; i++) this.setFunctionModule(8, i, getBit(bits, i))
    this.setFunctionModule(8, 7, getBit(bits, 6))
    this.setFunctionModule(8, 8, getBit(bits, 7))
    this.setFunctionModule(7, 8, getBit(bits, 8))
    for (let i = 9; i < 15; i++) this.setFunctionModule(14 - i, 8, getBit(bits, i))
    for (let i = 0; i < 8; i++) this.setFunctionModule(this.size - 1 - i, 8, getBit(bits, i))
    for (let i = 8; i < 15; i++) this.setFunctionModule(8, this.size - 15 + i, getBit(bits, i))
    this.setFunctionModule(8, this.size - 8, true)
  }

  private drawVersion(): void {
    if (this.version < 7) return
    let rem = this.version
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25)
    const bits = (this.version << 12) | rem
    for (let i = 0; i < 18; i++) {
      const color = getBit(bits, i)
      const a = this.size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      this.setFunctionModule(a, b, color)
      this.setFunctionModule(b, a, color)
    }
  }

  private drawFinderPattern(x: number, y: number): void {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        const xx = x + dx
        const yy = y + dy
        if (0 <= xx && xx < this.size && 0 <= yy && yy < this.size) {
          this.setFunctionModule(xx, yy, dist !== 2 && dist !== 4)
        }
      }
    }
  }

  private drawAlignmentPattern(x: number, y: number): void {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        this.setFunctionModule(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
      }
    }
  }

  private getAlignmentPatternPositions(): number[] {
    if (this.version === 1) return []
    const numAlign = Math.floor(this.version / 7) + 2
    const step = Math.floor((this.version * 8 + numAlign * 3 + 5) / (numAlign * 4 - 4)) * 2
    const result = [6]
    for (let pos = this.size - 7; result.length < numAlign; pos -= step) result.splice(1, 0, pos)
    return result
  }

  private addEccAndInterleave(data: readonly number[]): number[] {
    const ver = this.version
    const ecl = this.errorCorrectionLevel
    const numBlocks = QrMatrix.NUM_ERROR_CORRECTION_BLOCKS[ecl.ordinal][ver]
    const blockEccLen = QrMatrix.ECC_CODEWORDS_PER_BLOCK[ecl.ordinal][ver]
    const rawCodewords = Math.floor(QrMatrix.getNumRawDataModules(ver) / 8)
    const numShortBlocks = numBlocks - (rawCodewords % numBlocks)
    const shortBlockLen = Math.floor(rawCodewords / numBlocks)
    const blocks: number[][] = []
    const rsDiv = QrMatrix.reedSolomonComputeDivisor(blockEccLen)
    for (let i = 0, k = 0; i < numBlocks; i++) {
      const dat = data.slice(k, k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1))
      k += dat.length
      const ecc = QrMatrix.reedSolomonComputeRemainder(dat, rsDiv)
      if (i < numShortBlocks) dat.push(0)
      blocks.push(dat.concat(ecc))
    }
    const result: number[] = []
    for (let i = 0; i < blocks[0].length; i++) {
      blocks.forEach((block, j) => {
        if (i !== shortBlockLen - blockEccLen || j >= numShortBlocks) result.push(block[i])
      })
    }
    return result
  }

  private drawCodewords(data: readonly number[]): void {
    let i = 0
    for (let right = this.size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5
      for (let vert = 0; vert < this.size; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j
          const upward = ((right + 1) & 2) === 0
          const y = upward ? this.size - 1 - vert : vert
          if (!this.isFunction[y][x] && i < data.length * 8) {
            this.modules[y][x] = getBit(data[i >>> 3], 7 - (i & 7))
            i++
          }
        }
      }
    }
  }

  private applyMask(mask: number): void {
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        let invert = false
        switch (mask) {
          case 0: invert = (x + y) % 2 === 0; break
          case 1: invert = y % 2 === 0; break
          case 2: invert = x % 3 === 0; break
          case 3: invert = (x + y) % 3 === 0; break
          case 4: invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break
          case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break
          case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break
          case 7: invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break
        }
        if (!this.isFunction[y][x] && invert) this.modules[y][x] = !this.modules[y][x]
      }
    }
  }

  private getPenaltyScore(): number {
    let result = 0
    for (let y = 0; y < this.size; y++) {
      let runColor = false
      let runX = 0
      const runHistory = [0, 0, 0, 0, 0, 0, 0]
      for (let x = 0; x < this.size; x++) {
        if (this.modules[y][x] === runColor) {
          runX++
          if (runX === 5) result += QrMatrix.PENALTY_N1
          else if (runX > 5) result++
        } else {
          this.finderPenaltyAddHistory(runX, runHistory)
          if (!runColor) result += this.finderPenaltyCountPatterns(runHistory) * QrMatrix.PENALTY_N3
          runColor = this.modules[y][x]
          runX = 1
        }
      }
      result += this.finderPenaltyTerminateAndCount(runColor, runX, runHistory) * QrMatrix.PENALTY_N3
    }
    for (let x = 0; x < this.size; x++) {
      let runColor = false
      let runY = 0
      const runHistory = [0, 0, 0, 0, 0, 0, 0]
      for (let y = 0; y < this.size; y++) {
        if (this.modules[y][x] === runColor) {
          runY++
          if (runY === 5) result += QrMatrix.PENALTY_N1
          else if (runY > 5) result++
        } else {
          this.finderPenaltyAddHistory(runY, runHistory)
          if (!runColor) result += this.finderPenaltyCountPatterns(runHistory) * QrMatrix.PENALTY_N3
          runColor = this.modules[y][x]
          runY = 1
        }
      }
      result += this.finderPenaltyTerminateAndCount(runColor, runY, runHistory) * QrMatrix.PENALTY_N3
    }
    for (let y = 0; y < this.size - 1; y++) {
      for (let x = 0; x < this.size - 1; x++) {
        const color = this.modules[y][x]
        if (color === this.modules[y][x + 1] && color === this.modules[y + 1][x] && color === this.modules[y + 1][x + 1]) {
          result += QrMatrix.PENALTY_N2
        }
      }
    }
    let dark = 0
    for (const row of this.modules) dark = row.reduce((sum, color) => sum + (color ? 1 : 0), dark)
    const total = this.size * this.size
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1
    result += k * QrMatrix.PENALTY_N4
    return result
  }

  private finderPenaltyCountPatterns(runHistory: readonly number[]): number {
    const n = runHistory[1]
    const core = n > 0 && runHistory[2] === n && runHistory[3] === n * 3 && runHistory[4] === n && runHistory[5] === n
    return (core && runHistory[0] >= n * 4 && runHistory[6] >= n ? 1 : 0) +
      (core && runHistory[6] >= n * 4 && runHistory[0] >= n ? 1 : 0)
  }

  private finderPenaltyTerminateAndCount(currentRunColor: boolean, currentRunLength: number, runHistory: number[]): number {
    let len = currentRunLength
    if (currentRunColor) {
      this.finderPenaltyAddHistory(len, runHistory)
      len = 0
    }
    len += this.size
    this.finderPenaltyAddHistory(len, runHistory)
    return this.finderPenaltyCountPatterns(runHistory)
  }

  private finderPenaltyAddHistory(currentRunLength: number, runHistory: number[]): void {
    let len = currentRunLength
    if (runHistory[0] === 0) len += this.size
    runHistory.pop()
    runHistory.unshift(len)
  }

  private static getNumRawDataModules(ver: number): number {
    let result = (16 * ver + 128) * ver + 64
    if (ver >= 2) {
      const numAlign = Math.floor(ver / 7) + 2
      result -= (25 * numAlign - 10) * numAlign - 55
      if (ver >= 7) result -= 36
    }
    return result
  }

  private static getNumDataCodewords(ver: number, ecl: QrEcc): number {
    return Math.floor(QrMatrix.getNumRawDataModules(ver) / 8) -
      QrMatrix.ECC_CODEWORDS_PER_BLOCK[ecl.ordinal][ver] * QrMatrix.NUM_ERROR_CORRECTION_BLOCKS[ecl.ordinal][ver]
  }

  private static reedSolomonComputeDivisor(degree: number): number[] {
    const result = new Array<number>(degree).fill(0)
    result[degree - 1] = 1
    let root = 1
    for (let i = 0; i < degree; i++) {
      for (let j = 0; j < result.length; j++) {
        result[j] = QrMatrix.reedSolomonMultiply(result[j], root)
        if (j + 1 < result.length) result[j] ^= result[j + 1]
      }
      root = QrMatrix.reedSolomonMultiply(root, 0x02)
    }
    return result
  }

  private static reedSolomonComputeRemainder(data: readonly number[], divisor: readonly number[]): number[] {
    const result = divisor.map(() => 0)
    for (const b of data) {
      const factor = b ^ (result.shift() ?? 0)
      result.push(0)
      divisor.forEach((coef, i) => { result[i] ^= QrMatrix.reedSolomonMultiply(coef, factor) })
    }
    return result
  }

  private static reedSolomonMultiply(x: number, y: number): number {
    let z = 0
    for (let i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11D)
      z ^= ((y >>> i) & 1) * x
    }
    return z
  }
}

/** QrSvgData describes the geometry needed to render a local SVG QR code. */
export type QrSvgData = {
  size: number // Matrix module count excluding quiet zone
  viewSize: number // SVG viewBox width and height including quiet zone
  path: string // Compound SVG path covering all dark modules
}

/** encodeQrSvg encodes a payment URI into SVG path data at ECC level M.
 * Returns null for empty, overlong or unencodable inputs so callers can fall
 * back cleanly without throwing or requesting remote QR image services. */
export function encodeQrSvg(text: string): QrSvgData | null {
  if (!text || text.length > maxQrInputChars) return null
  try {
    const qr = QrMatrix.encodeText(text, QrEcc.MEDIUM)
    const parts: string[] = []
    for (let y = 0; y < qr.size; y++) {
      for (let x = 0; x < qr.size; x++) {
        if (qr.getModule(x, y)) parts.push(`M${x + qrQuietModules},${y + qrQuietModules}h1v1h-1z`)
      }
    }
    return {
      size: qr.size,
      viewSize: qr.size + qrQuietModules * 2,
      path: parts.join(''),
    }
  } catch {
    return null
  }
}
