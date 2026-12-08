export type ParsedRecord = { type: string; [key: string]: unknown }

/** UTF-8 解码器在一块输入前后的挂起状态（被切块边界截断、尚未 emit 的序列字节）。 */
export type DecoderSnapshot = {
  /** 本块解码前解码器持有的挂起字节数 */
  pendingBefore: number
  /** 本块解码后仍挂起的字节数 */
  pendingAfter: number
  /** 挂起字节的原始十六进制（无挂起时为 ''） */
  pendingHexAfter: string
}

/**
 * 可回查的轨迹行：一块输入解析前后的状态快照。
 * offset/bytes/state/output 四列与旧版语义完全一致；
 * 其余列为新增审计字段——只观测解析过程，不参与任何解析决策，
 * 因此轨迹的存在不会改变解析结果。
 */
export type TraceRow = {
  // 原始列（语义不变）
  offset: number
  bytes: number
  state: string
  output: string
  // 审计列
  /** 行序号（即第几块；末尾的 END/TRUNCATED 合成行也算一行） */
  index: number
  /** 切片结束偏移（左闭右开区间的右端） */
  sliceEnd: number
  /** 本块原始字节的十六进制（轨迹自行保留原始字节，便于回查） */
  sliceHex: string
  /** 行缓冲在本块处理前后的长度（字符数） */
  bufferBefore: number
  bufferAfter: number
  /** 本块处理后缓冲内容的 UTF-8 字节数 */
  bufferBytesAfter: number
  /** 完整帧（已解析记录）数在本块前后的值 */
  framesBefore: number
  framesAfter: number
  decoder: DecoderSnapshot
  /** 本块出错时的稳定字节偏移（指向字节流，与切块大小无关）；未出错为 null */
  errorOffset: number | null
  /** 出错字节区间 [start, end) */
  errorRange: [number, number] | null
  /** 是否为末尾的 END/TRUNCATED 合成行 */
  final: boolean
}

export type ParseResult = {
  records: ParsedRecord[]
  trace: TraceRow[]
  error: string | null
  decoded: string
  /** 稳定错误偏移：始终指向字节流中的出错位置，不随切块大小变化 */
  errorOffset: number | null
  errorRange: [number, number] | null
  /** 解析停止时仍未提交的缓冲文本（错误恢复用；独立于轨迹显示，清屏不清缓冲） */
  finalBuffer: string
  /** finalBuffer 首字符在字节流中的偏移；恢复字节区间即 [finalBufferStart, totalBytes) */
  finalBufferStart: number
  /** 解析结束时解码器仍挂起的字节数 */
  decoderPendingAtEnd: number
  totalBytes: number
}

export const sampleInput = '{"type":"hello","text":"温度\\n🌡️"}\n{"type":"metric","value":23.4,"unit":"C"}\n{"type":"close","ok":true}\n'

const encoder = new TextEncoder()

/** 字节的十六进制表示，空格分隔（如 "e6 b8 a9"）。 */
export function hexOf(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += (i === 0 ? '' : ' ') + bytes[i].toString(16).padStart(2, '0')
  return out
}

/**
 * 流式 UTF-8 解码器在消费 bytes[0..end) 后挂起的字节数，
 * 即 end 之前构成不完整序列前缀的尾部字节数（0–4）。
 */
export function utf8PendingLength(bytes: Uint8Array, end: number): number {
  let i = end - 1
  let continuation = 0
  while (i >= 0 && continuation < 3 && (bytes[i] & 0xc0) === 0x80) {
    continuation++
    i--
  }
  if (i < 0) return 0
  const lead = bytes[i]
  const needed = lead < 0x80 ? 1 : lead < 0xc0 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
  const have = end - i
  return have < needed ? have : 0
}

/**
 * 首个非法 UTF-8 字节的偏移（序列起始处）；末尾截断的不完整序列
 * 不算非法（那是挂起/截断问题），此时返回 null。
 */
export function firstInvalidUtf8Offset(bytes: Uint8Array): number | null {
  let i = 0
  while (i < bytes.length) {
    const b = bytes[i]
    if (b < 0x80) { i += 1; continue }
    if (b < 0xc2) return i // 游离延续字节或过长编码 C0/C1
    if (b < 0xe0) {
      if (i + 1 >= bytes.length) return null
      if ((bytes[i + 1] & 0xc0) !== 0x80) return i
      i += 2; continue
    }
    if (b < 0xf0) {
      if (i + 1 >= bytes.length) return null
      const lo = b === 0xe0 ? 0xa0 : 0x80
      const hi = b === 0xed ? 0x9f : 0xbf // ED：排除代理区
      const b1 = bytes[i + 1]
      if (b1 < lo || b1 > hi) return i
      if (i + 2 >= bytes.length) return null
      if ((bytes[i + 2] & 0xc0) !== 0x80) return i
      i += 3; continue
    }
    if (b <= 0xf4) {
      if (i + 1 >= bytes.length) return null
      const lo = b === 0xf0 ? 0x90 : 0x80
      const hi = b === 0xf4 ? 0x8f : 0xbf // F4：不超过 U+10FFFF
      const b1 = bytes[i + 1]
      if (b1 < lo || b1 > hi) return i
      if (i + 2 >= bytes.length) return null
      if ((bytes[i + 2] & 0xc0) !== 0x80) return i
      if (i + 3 >= bytes.length) return null
      if ((bytes[i + 3] & 0xc0) !== 0x80) return i
      i += 4; continue
    }
    return i // 0xf5..0xff
  }
  return null
}

/** 核心解析器：按字节切块流式解析 NDJSON。轨迹只观测，不改变解析结果。 */
export function parseBytes(bytes: Uint8Array, chunkSize: number): ParseResult {
  const size = Math.max(1, Math.floor(chunkSize) || 1)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const records: ParsedRecord[] = []
  const trace: TraceRow[] = []
  let buffer = ''
  let decoded = ''
  let error: string | null = null
  let errorOffset: number | null = null
  let errorRange: [number, number] | null = null
  // buffer 首字符在字节流中的偏移；随完整行的提交而推进
  let bufferStartByte = 0

  const pushRow = (
    offset: number,
    slice: Uint8Array,
    state: string,
    output: string,
    before: { buffer: number; frames: number; pending: number },
    pendingAfter: number,
    final: boolean,
  ): void => {
    const sliceEnd = offset + slice.length
    trace.push({
      offset,
      bytes: slice.length,
      state,
      output,
      index: trace.length,
      sliceEnd,
      sliceHex: hexOf(slice),
      bufferBefore: before.buffer,
      bufferAfter: buffer.length,
      bufferBytesAfter: encoder.encode(buffer).length,
      framesBefore: before.frames,
      framesAfter: records.length,
      decoder: {
        pendingBefore: before.pending,
        pendingAfter,
        pendingHexAfter: hexOf(bytes.slice(sliceEnd - pendingAfter, sliceEnd)),
      },
      errorOffset,
      errorRange,
      final,
    })
  }

  const finish = (finalBufferStart: number, decoderPendingAtEnd: number): ParseResult => ({
    records,
    trace,
    error,
    decoded,
    errorOffset,
    errorRange,
    finalBuffer: buffer,
    finalBufferStart,
    decoderPendingAtEnd,
    totalBytes: bytes.length,
  })

  for (let offset = 0; offset < bytes.length; offset += size) {
    const slice = bytes.slice(offset, Math.min(bytes.length, offset + size))
    const before = { buffer: buffer.length, frames: records.length, pending: utf8PendingLength(bytes, offset) }
    let text: string
    try {
      text = decoder.decode(slice, { stream: true })
    } catch (caught) {
      // UTF-8 解码失败：错误偏移定位到首个非法字节（稳定，不随切块变化）
      error = caught instanceof Error ? `byte ${offset}: ${caught.message}` : `byte ${offset}: decode failed`
      const bad = firstInvalidUtf8Offset(bytes)
      errorOffset = bad ?? offset
      errorRange = [errorOffset, Math.min(bytes.length, errorOffset + 1)]
      pushRow(offset, slice, 'ERROR', error, before, before.pending, false)
      return finish(bufferStartByte, before.pending)
    }
    decoded += text
    buffer += text
    const lines = buffer.split('\n')
    const tail = lines.pop() ?? ''
    let failedLine = -1
    let failedLineStart = 0
    let failedMessage = ''
    for (let k = 0; k < lines.length; k++) {
      const line = lines[k]
      const lineBytes = encoder.encode(line).length + 1 // + '\n'
      if (!line.trim()) {
        bufferStartByte += lineBytes
        continue
      }
      try {
        records.push(JSON.parse(line) as ParsedRecord)
      } catch (caught) {
        // JSON 解析失败：错误偏移定位到失败行的行首（稳定，不随切块变化）
        failedMessage = caught instanceof Error ? `byte ${offset}: ${caught.message}` : `byte ${offset}: decode failed`
        error = failedMessage
        failedLine = k
        failedLineStart = bufferStartByte
        break
      }
      bufferStartByte += lineBytes
    }
    if (failedLine >= 0) {
      // 恢复缓冲 = 失败行起所有已解码但未提交的文本
      const rest = lines.slice(failedLine).join('\n')
      buffer = tail === '' ? (rest === '' ? '' : `${rest}\n`) : rest === '' ? tail : `${rest}\n${tail}`
      errorOffset = failedLineStart
      errorRange = [failedLineStart, failedLineStart + encoder.encode(lines[failedLine]).length]
      pushRow(offset, slice, 'ERROR', failedMessage, before, utf8PendingLength(bytes, offset + slice.length), false)
      return finish(failedLineStart, utf8PendingLength(bytes, offset + slice.length))
    }
    buffer = tail
    pushRow(
      offset,
      slice,
      buffer ? 'CONTINUE / buffered' : 'RECORD BOUNDARY',
      records.length ? `${records.length} records` : 'no complete record',
      before,
      utf8PendingLength(bytes, offset + slice.length),
      false,
    )
  }

  const pendingAtEnd = utf8PendingLength(bytes, bytes.length)
  const bufferBeforeFlush = buffer.length
  let flushFailed = false
  try {
    const tail = decoder.decode()
    decoded += tail
    buffer += tail
    if (buffer.trim()) {
      // 截断的末帧：错误偏移指向未终结记录的起点
      error = `truncated final record at byte ${bytes.length}`
      errorOffset = bufferStartByte
      errorRange = [bufferStartByte, bytes.length]
    }
  } catch {
    // 末尾 UTF-8 序列不完整：错误偏移指向残缺序列的起点
    flushFailed = true
    error = `incomplete UTF-8 sequence at byte ${bytes.length}`
    errorOffset = bytes.length - pendingAtEnd
    errorRange = [errorOffset, bytes.length]
  }
  pushRow(
    bytes.length,
    bytes.slice(bytes.length),
    error ? 'TRUNCATED' : 'END',
    error ?? `${records.length} records complete`,
    { buffer: bufferBeforeFlush, frames: records.length, pending: pendingAtEnd },
    flushFailed ? pendingAtEnd : 0,
    true,
  )
  return finish(bufferStartByte, flushFailed ? pendingAtEnd : 0)
}

export function parseChunks(input: string, chunkSize: number): ParseResult {
  return parseBytes(encoder.encode(input), chunkSize)
}

export function partitionSignature(input: string, sizes: number[]): string {
  return sizes.map((size) => {
    const result = parseChunks(input, size)
    return result.error ?? JSON.stringify(result.records)
  }).join('|')
}

/**
 * 终态快照：用于跨切分对照。注意旧版 error 字符串内嵌块偏移（随切块变化），
 * 因此对照只用稳定字段——帧数、记录序列、稳定错误偏移、恢复缓冲起点。
 */
export type FinalSnapshot = {
  frames: number
  recordsSignature: string
  errorOffset: number | null
  finalBuffer: string
  finalBufferStart: number
  decodedLength: number
}

export function snapshotOf(result: ParseResult): FinalSnapshot {
  return {
    frames: result.records.length,
    recordsSignature: JSON.stringify(result.records),
    errorOffset: result.errorOffset,
    finalBuffer: result.finalBuffer,
    finalBufferStart: result.finalBufferStart,
    decodedLength: result.decoded.length,
  }
}

/** 跨切分一致性：只比较与切块无关的稳定字段。 */
export function snapshotsEqual(a: FinalSnapshot, b: FinalSnapshot): boolean {
  return (
    a.frames === b.frames &&
    a.recordsSignature === b.recordsSignature &&
    a.errorOffset === b.errorOffset &&
    a.finalBufferStart === b.finalBufferStart
  )
}

export const defaultSuiteSizes = [1, 2, 3, 5, 8, 13]

export type SuiteEntry = { size: number; result: ParseResult; snapshot: FinalSnapshot }
export type SplitSuite = { sizes: number[]; totalBytes: number; entries: SuiteEntry[]; agree: boolean }

/** 同一组切分大小跑一遍输入，并对照各切分的终态快照。 */
export function runSplitSuite(input: string, sizes: number[] = defaultSuiteSizes): SplitSuite {
  const entries = sizes.map((size) => {
    const result = parseChunks(input, size)
    return { size, result, snapshot: snapshotOf(result) }
  })
  const agree = entries.length < 2 || entries.every((entry) => snapshotsEqual(entry.snapshot, entries[0].snapshot))
  return { sizes: [...sizes], totalBytes: encoder.encode(input).length, entries, agree }
}

/** 轻量套件摘要：可安全存入运行历史（不被后续运行覆盖）。 */
export type SuiteSummaryEntry = { size: number; frames: number; error: string | null; errorOffset: number | null }
export type SuiteSummary = { sizes: number[]; totalBytes: number; agree: boolean; entries: SuiteSummaryEntry[] }

export function summarizeSuite(input: string, sizes: number[] = defaultSuiteSizes): SuiteSummary {
  const suite = runSplitSuite(input, sizes)
  return {
    sizes: suite.sizes,
    totalBytes: suite.totalBytes,
    agree: suite.agree,
    entries: suite.entries.map((entry) => ({
      size: entry.size,
      frames: entry.snapshot.frames,
      error: entry.result.error,
      errorOffset: entry.snapshot.errorOffset,
    })),
  }
}

export type LocatedRange = { start: number; end: number; hex: string; matches: boolean }

/**
 * 把用户选中的轨迹行定位回原始字节区间：
 * 返回该行切片在字节流中的区间与原始字节，并校验与轨迹记录是否一致。
 */
export function locateTraceRow(row: TraceRow, bytes: Uint8Array): LocatedRange {
  const end = Math.min(row.sliceEnd, bytes.length)
  const start = Math.min(row.offset, end)
  const hex = hexOf(bytes.slice(start, end))
  return { start, end, hex, matches: start === row.offset && end === row.sliceEnd && hex === row.sliceHex }
}

export type RecoveryView = { start: number; end: number; text: string; hex: string; pendingBytes: number }

/**
 * 错误恢复视图：数据全部来自 ParseResult 的恢复字段与原始字节流，
 * 不读取轨迹行——因此清除轨迹显示不会清空仍用于错误恢复的缓冲。
 */
export function recoveryViewOf(result: ParseResult, bytes: Uint8Array): RecoveryView {
  const start = Math.min(result.finalBufferStart, bytes.length)
  return {
    start,
    end: bytes.length,
    text: result.finalBuffer,
    hex: hexOf(bytes.slice(start)),
    pendingBytes: result.decoderPendingAtEnd,
  }
}
