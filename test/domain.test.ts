/**
 * 解析状态轨迹验证套件（node --experimental-strip-types 或直接 node 运行）。
 *
 * 覆盖需求：
 *  1. 轨迹不改变解析结果（与旧版参考实现逐字段对照）
 *  2. 轨迹保留原始字节 / 切片边界 / 缓冲变化，且行可定位到相同原始字节区间
 *  3. 多帧跨块输入的逐块前后状态快照链（缓冲、帧数、UTF-8 挂起）
 *  4. 同一输入跨切分大小的终态快照对照
 *  5. 错误偏移稳定回映字节流（JSON 错 / 截断帧 / 非法 UTF-8 / 残缺序列）
 *  6. 清除轨迹显示后恢复缓冲仍可用
 *  7. 修改输入重跑同一组切分，历史结果不被新结果覆盖
 */
import {
  defaultSuiteSizes,
  firstInvalidUtf8Offset,
  hexOf,
  locateTraceRow,
  parseBytes,
  parseChunks,
  recoveryViewOf,
  runSplitSuite,
  sampleInput,
  snapshotOf,
  snapshotsEqual,
  utf8PendingLength,
} from '../src/domain.ts'
import type { ParseResult, TraceRow } from '../src/domain.ts'

// ---------------------------------------------------------------- 测试工具

let passed = 0
let failed = 0
const failures: string[] = []

function check(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed++
  } else {
    failed++
    failures.push(detail ? `${name} — ${detail}` : name)
  }
}

function section(title: string): void {
  console.log(`\n== ${title}`)
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const enc = new TextEncoder()
const dec = new TextDecoder()

// -------------------------------------------------- 旧版参考实现（结果基准）
// 与重写前的 parseChunks 逻辑逐行一致，用于证明“轨迹不改变解析结果”。

type RefRow = { offset: number; bytes: number; state: string; output: string }
type RefResult = { records: unknown[]; trace: RefRow[]; error: string | null; decoded: string }

function referenceParse(input: string, chunkSize: number): RefResult {
  const bytes = enc.encode(input)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const records: unknown[] = []
  const trace: RefRow[] = []
  let buffer = ''
  let decoded = ''
  let error: string | null = null
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.slice(offset, Math.min(bytes.length, offset + chunkSize))
    try {
      const text = decoder.decode(slice, { stream: true })
      decoded += text
      buffer += text
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        records.push(JSON.parse(line))
      }
      trace.push({ offset, bytes: slice.length, state: buffer ? 'CONTINUE / buffered' : 'RECORD BOUNDARY', output: records.length ? `${records.length} records` : 'no complete record' })
    } catch (caught) {
      error = caught instanceof Error ? `byte ${offset}: ${caught.message}` : `byte ${offset}: decode failed`
      trace.push({ offset, bytes: slice.length, state: 'ERROR', output: error })
      return { records, trace, error, decoded }
    }
  }
  try {
    const tail = decoder.decode()
    decoded += tail
    buffer += tail
    if (buffer.trim()) error = `truncated final record at byte ${bytes.length}`
  } catch {
    error = `incomplete UTF-8 sequence at byte ${bytes.length}`
  }
  trace.push({ offset: bytes.length, bytes: 0, state: error ? 'TRUNCATED' : 'END', output: error ?? `${records.length} records complete` })
  return { records, trace, error, decoded }
}

// ---------------------------------------------------------------- 语料

const MULTI_FRAME = sampleInput // 3 帧，含 2/3/4 字节 UTF-8 字符，跨块
const TRUNCATED = '{"type":"hello","text":"跨块 UTF-8 🌡️"}\n{"type":"metric","value":23.4}'
const BAD_JSON = '{"type":"a"}\n{"type":oops}\n{"type":"b"}\n'
const BLANK_LINES = '\n{"type":"a"}\n\n{"type":"b"}\n'
const EMOJI_LINE = '{"a":"🌡️ 温度"}\n{"b":"é"}\n'
const BAD_JSON_EMOJI = '🌡️\n{"type":"a"}\n'

const STRING_INPUTS: Record<string, string> = {
  multiFrame: MULTI_FRAME,
  truncated: TRUNCATED,
  badJson: BAD_JSON,
  blankLines: BLANK_LINES,
  emojiLine: EMOJI_LINE,
  badJsonEmoji: BAD_JSON_EMOJI,
  empty: '',
  newlineOnly: '\n',
  noTrailingNewline: '{"a":1}',
  singleLine: '{"a":1}\n',
  scalarLine: '"just a string"\n',
  nullLine: 'null\n',
  crlf: '{"a":1}\r\n{"b":2}\r\n',
}

const BYTE_INPUTS: Record<string, Uint8Array> = {
  invalidByte: (() => { const p = enc.encode('{"a":1}\n'); const q = enc.encode('\n{"b":2}\n'); const out = new Uint8Array(p.length + 1 + q.length); out.set(p); out[p.length] = 0xff; out.set(q, p.length + 1); return out })(),
  truncatedUtf8: (() => { const p = enc.encode('{"a":1}\n'); const out = new Uint8Array(p.length + 2); out.set(p); out[p.length] = 0xe6; out[p.length + 1] = 0xb8; return out })(),
  strayContinuation: (() => { const p = enc.encode('{"a":1}\n'); const out = new Uint8Array(p.length + 1); out.set(p); out[p.length] = 0x80; return out })(),
}

const SIZES = [1, 2, 3, 5, 8, 13, 64]

// ---------------------------------------------------------------- 通用断言

function assertResultMatchesReference(name: string, input: string, size: number, result: ParseResult): void {
  const ref = referenceParse(input, size)
  const tag = `${name}@${size}`
  check(`${tag} records 一致`, JSON.stringify(result.records) === JSON.stringify(ref.records), `${JSON.stringify(result.records)} != ${JSON.stringify(ref.records)}`)
  check(`${tag} error 一致`, result.error === ref.error, `${JSON.stringify(result.error)} != ${JSON.stringify(ref.error)}`)
  check(`${tag} decoded 一致`, result.decoded === ref.decoded)
  check(`${tag} 轨迹行数一致`, result.trace.length === ref.trace.length, `${result.trace.length} != ${ref.trace.length}`)
  const rowsOk = result.trace.every((row, i) => {
    const r = ref.trace[i]
    return r !== undefined && row.offset === r.offset && row.bytes === r.bytes && row.state === r.state && row.output === r.output
  })
  check(`${tag} 轨迹原始列(offset/bytes/state/output)一致`, rowsOk)
}

function assertTraceIntegrity(name: string, bytes: Uint8Array, result: ParseResult): void {
  const tag = name
  const rows = result.trace
  check(`${tag} 至少一行轨迹`, rows.length >= 1)
  const dataRows = rows.filter((r) => !r.final)
  const finalRows = rows.filter((r) => r.final)
  const stoppedEarly = rows[rows.length - 1].state === 'ERROR' // 中途出错：解析提前停止
  if (stoppedEarly) {
    check(`${tag} 出错停止时无末尾合成行`, finalRows.length === 0)
  } else {
    check(`${tag} 合成行恰好一行且在末尾`, finalRows.length === 1 && rows[rows.length - 1].final === true)
  }

  // 切片边界铺满已消费的字节流前缀
  if (dataRows.length > 0) {
    check(`${tag} 首块从 0 开始`, dataRows[0].offset === 0)
    const tiled = dataRows.every((r, i) => i === 0 || dataRows[i - 1].sliceEnd === r.offset)
    check(`${tag} 切片首尾相接`, tiled)
    const consumed = dataRows[dataRows.length - 1].sliceEnd
    if (stoppedEarly) {
      check(`${tag} 出错停止时切片铺满已消费前缀`, consumed <= result.totalBytes)
    } else {
      check(`${tag} 末块结束于 totalBytes`, consumed === result.totalBytes)
    }
    check(`${tag} 切片字节总和 == 已消费字节`, dataRows.reduce((n, r) => n + r.bytes, 0) === consumed)
  } else {
    check(`${tag} 空输入无数据行`, result.totalBytes === 0)
  }
  if (!stoppedEarly) {
    const last = rows[rows.length - 1]
    check(`${tag} 合成行 offset == totalBytes 且 bytes == 0`, last.offset === result.totalBytes && last.bytes === 0)
  }

  // 每行可定位到相同原始字节区间（模拟用户逐行选中）
  const locatedOk = rows.every((row) => {
    const a = locateTraceRow(row, bytes)
    const b = locateTraceRow(row, bytes) // 再次定位，结果必须相同
    return a.matches && b.matches && a.start === b.start && a.end === b.end && a.hex === b.hex && a.hex === row.sliceHex
  })
  check(`${tag} 选中任意轨迹行均可定位到相同原始字节区间`, locatedOk)

  // 逐块前后状态快照链：前一行的 after == 后一行的 before
  let chainOk = true
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].bufferBefore !== rows[i - 1].bufferAfter) chainOk = false
    if (rows[i].framesBefore !== rows[i - 1].framesAfter) chainOk = false
    if (rows[i].decoder.pendingBefore !== rows[i - 1].decoder.pendingAfter) chainOk = false
  }
  check(`${tag} 缓冲/帧数/解码器状态链前后衔接`, chainOk)
  check(`${tag} 首行快照从零开始`, rows[0].bufferBefore === 0 && rows[0].framesBefore === 0 && rows[0].decoder.pendingBefore === 0)

  // 缓冲变化自洽：after - before 与帧产出不矛盾（帧数单调不减）
  check(`${tag} 帧数单调不减`, rows.every((r) => r.framesAfter >= r.framesBefore))
  check(`${tag} 缓冲长度非负`, rows.every((r) => r.bufferAfter >= 0 && r.bufferBytesAfter >= 0))

  // 恢复区间可回映字节流
  check(`${tag} finalBufferStart 在流内`, result.finalBufferStart >= 0 && result.finalBufferStart <= result.totalBytes)
  if (result.error === null) {
    check(`${tag} 无错误时 finalBuffer 精确覆盖流尾`, result.finalBufferStart + enc.encode(result.finalBuffer).length === result.totalBytes)
  }
  if (result.errorOffset !== null) {
    check(`${tag} errorOffset 在流内`, result.errorOffset >= 0 && result.errorOffset <= result.totalBytes)
    check(`${tag} errorRange 在流内且非空`, result.errorRange !== null && result.errorRange[0] >= 0 && result.errorRange[1] <= result.totalBytes && result.errorRange[0] <= result.errorRange[1])
  }
}

function assertSuiteAgrees(name: string, input: string): void {
  const suite = runSplitSuite(input, SIZES)
  check(`${name} 跨切分终态快照一致`, suite.agree, suite.entries.map((e) => `${e.size}:${JSON.stringify(e.snapshot)}`).join(' | '))
  if (suite.entries.every((e) => e.result.error === null)) {
    // 无错误时恢复缓冲内容也必须逐字节一致
    const tails = suite.entries.map((e) => e.snapshot.finalBuffer)
    check(`${name} 无错误时恢复缓冲跨切分一致`, tails.every((t) => t === tails[0]))
    const decoded = suite.entries.map((e) => e.snapshot.decodedLength)
    check(`${name} 无错误时 decoded 跨切分一致`, decoded.every((d) => d === decoded[0]))
  }
}

// ---------------------------------------------------------------- 1. 结果不变

section('1. 轨迹不改变解析结果（对照旧版参考实现）')
for (const [name, input] of Object.entries(STRING_INPUTS)) {
  for (const size of SIZES) {
    assertResultMatchesReference(name, input, size, parseChunks(input, size))
  }
}

// ---------------------------------------------------------------- 2/3. 轨迹完整性 + 快照链

section('2. 轨迹保留原始字节/切片边界/缓冲变化，行可定位')
section('3. 多帧跨块的逐块前后状态快照链')
for (const [name, input] of Object.entries(STRING_INPUTS)) {
  for (const size of SIZES) {
    assertTraceIntegrity(`${name}@${size}`, enc.encode(input), parseChunks(input, size))
  }
}
for (const [name, bytes] of Object.entries(BYTE_INPUTS)) {
  for (const size of SIZES) {
    assertTraceIntegrity(`${name}@${size}`, bytes, parseBytes(bytes, size))
  }
}

// ---------------------------------------------------------------- 4. 跨切分对照

section('4. 同一输入跨切分大小的终态快照对照')
for (const [name, input] of Object.entries(STRING_INPUTS)) {
  assertSuiteAgrees(name, input)
}
for (const [name, bytes] of Object.entries(BYTE_INPUTS)) {
  const snaps = SIZES.map((size) => snapshotOf(parseBytes(bytes, size)))
  if (name === 'truncatedUtf8') {
    // 末尾残缺序列：错误在流尾，各切分提交相同，终态快照必须完全一致
    check(`${name} 跨切分终态快照一致`, snaps.every((s) => snapshotsEqual(s, snaps[0])), snaps.map((s) => JSON.stringify(s)).join(' | '))
  } else {
    // 流中途的致命解码错误：出错块内未提交文本随切块不同而不同（与旧版一致），
    // 但稳定错误偏移必须唯一、已提交记录必须互为前缀链、恢复区间必须覆盖错误点
    const offsets = new Set(snaps.map((s) => s.errorOffset))
    check(`${name} 错误偏移跨切分唯一`, offsets.size === 1, [...offsets].join(','))
    check(`${name} 错误偏移 == 首个非法字节`, snaps[0].errorOffset === firstInvalidUtf8Offset(bytes))
    const recs = snaps.map((s) => JSON.parse(s.recordsSignature) as unknown[])
    const byLen = [...recs].sort((a, b) => a.length - b.length)
    const prefixChain = byLen.every((r, i) => {
      if (i === 0) return true
      const prev = byLen[i - 1]
      return prev.every((v, k) => JSON.stringify(v) === JSON.stringify(r[k]))
    })
    check(`${name} 各切分已提交记录互为前缀链`, prefixChain)
    check(`${name} 恢复区间覆盖错误点`, snaps.every((s) => s.errorOffset !== null && s.finalBufferStart <= s.errorOffset))
  }
}

// ---------------------------------------------------------------- 5. 错误偏移回映

section('5. 错误偏移稳定回映字节流')

// 5a. JSON 错误：偏移 == 失败行行首，跨切分稳定；区间字节解码回失败行
{
  const bytes = enc.encode(BAD_JSON)
  const badLineStart = bytes.length - enc.encode('{"type":oops}\n{"type":"b"}\n').length
  const offsets = new Set<number>()
  for (const size of SIZES) {
    const r = parseChunks(BAD_JSON, size)
    check(`badJson@${size} errorOffset == 失败行行首`, r.errorOffset === badLineStart, `${r.errorOffset} != ${badLineStart}`)
    check(`badJson@${size} errorRange 解码回失败行`, dec.decode(bytes.slice(r.errorRange![0], r.errorRange![1])) === '{"type":oops}')
    check(`badJson@${size} 旧版 error 字符串保持块偏移语义`, r.error !== null && r.error.startsWith('byte '))
    offsets.add(r.errorOffset!)
  }
  check('badJson 错误偏移跨切分唯一', offsets.size === 1, [...offsets].join(','))
}

// 5b. 截断末帧：偏移 == 未终结记录起点；区间字节 == 恢复缓冲
{
  const bytes = enc.encode(TRUNCATED)
  const tailStart = bytes.length - enc.encode('{"type":"metric","value":23.4}').length
  for (const size of SIZES) {
    const r = parseChunks(TRUNCATED, size)
    check(`truncated@${size} errorOffset == 末帧起点`, r.errorOffset === tailStart, `${r.errorOffset} != ${tailStart}`)
    check(`truncated@${size} 错误区间字节 == 恢复缓冲`, dec.decode(bytes.slice(r.errorRange![0], r.errorRange![1])) === r.finalBuffer)
    check(`truncated@${size} 恢复区间 == [finalBufferStart, totalBytes)`, r.finalBufferStart === tailStart && r.errorRange![1] === r.totalBytes)
  }
}

// 5c. 非法 UTF-8 字节：偏移 == 首个非法字节；该字节即 0xff
{
  const bytes = BYTE_INPUTS.invalidByte
  const badAt = firstInvalidUtf8Offset(bytes)
  check('invalidByte 扫描定位到 0xff', badAt !== null && bytes[badAt] === 0xff)
  const offsets = new Set<number>()
  for (const size of SIZES) {
    const r = parseBytes(bytes, size)
    check(`invalidByte@${size} errorOffset == 首个非法字节`, r.errorOffset === badAt, `${r.errorOffset} != ${badAt}`)
    check(`invalidByte@${size} 偏移处字节即 0xff`, bytes[r.errorOffset!] === 0xff)
    offsets.add(r.errorOffset!)
  }
  check('invalidByte 错误偏移跨切分唯一', offsets.size === 1, [...offsets].join(','))
}

// 5d. 末尾残缺 UTF-8 序列：偏移 == 残缺序列起点
{
  const bytes = BYTE_INPUTS.truncatedUtf8
  for (const size of SIZES) {
    const r = parseBytes(bytes, size)
    check(`truncatedUtf8@${size} errorOffset == 残缺序列起点`, r.errorOffset === bytes.length - 2, `${r.errorOffset}`)
    check(`truncatedUtf8@${size} 解码器挂起 2 字节`, r.decoderPendingAtEnd === 2)
    check(`truncatedUtf8@${size} 合成行保留挂起字节`, r.trace[r.trace.length - 1].decoder.pendingHexAfter === 'e6 b8')
  }
}

// 5e. 多帧跨块：帧计数与挂起状态符合预期
{
  const r = parseChunks(MULTI_FRAME, 5)
  check('多帧@5 最终 3 帧', r.records.length === 3 && r.error === null)
  check('多帧@5 各块帧增量之和 == 3', r.trace.reduce((n, row) => n + (row.framesAfter - row.framesBefore), 0) === 3)
  const straddled = r.trace.filter((row) => row.decoder.pendingAfter > 0)
  check('多帧@5 存在跨块 UTF-8 挂起行', straddled.length > 0)
  const prefixOk = straddled.every((row) => {
    const hex = row.decoder.pendingHexAfter.split(' ')
    const lead = parseInt(hex[0], 16)
    const needed = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
    return hex.length < needed // 挂起字节必为某序列的真前缀
  })
  check('多帧@5 挂起字节均为合法序列前缀', prefixOk)
  // 挂起字节 + 后续字节应拼回完整字符（流式解码，末尾不强制 flush）
  const first = straddled[0]
  const joined = new TextDecoder().decode(enc.encode(MULTI_FRAME).slice(first.sliceEnd - first.decoder.pendingAfter, first.sliceEnd + 4), { stream: true })
  check('多帧@5 挂起字节与后续字节拼回完整字符', [...joined].length >= 1 && !joined.includes('�'))
}

// ---------------------------------------------------------------- 6. 清除显示不清恢复缓冲

section('6. 清除轨迹显示后恢复缓冲仍可用')
for (const [name, input] of Object.entries({ truncated: TRUNCATED, badJson: BAD_JSON, multiFrame: MULTI_FRAME })) {
  const bytes = enc.encode(input)
  const result = parseChunks(input, 5)
  const before = recoveryViewOf(result, bytes)
  result.trace.length = 0 // 模拟“清除显示记录”：轨迹行全部丢弃
  const after = recoveryViewOf(result, bytes)
  check(`${name} 清除轨迹后恢复视图不变`, JSON.stringify(before) === JSON.stringify(after))
  check(`${name} 恢复缓冲仍在`, after.start === result.finalBufferStart && after.end === result.totalBytes && after.text === result.finalBuffer)
}

// ---------------------------------------------------------------- 7. 历史不被新结果覆盖

section('7. 修改输入重跑同组切分，历史结果不被覆盖')
{
  const suiteA = runSplitSuite(MULTI_FRAME, defaultSuiteSizes)
  const frozenA = JSON.stringify(suiteA, (key, value) => (key === 'result' ? undefined : value))
  const modified = MULTI_FRAME + '{"type":"extra","n":4}\n'
  const suiteB = runSplitSuite(modified, defaultSuiteSizes)
  check('重跑后历史套件 A 未变', JSON.stringify(suiteA, (key, value) => (key === 'result' ? undefined : value)) === frozenA)
  check('新输入套件 B 独立且一致', suiteB.agree && suiteB.totalBytes !== suiteA.totalBytes)

  // 历史错误偏移回到各自字节流
  const errA = runSplitSuite(BAD_JSON, defaultSuiteSizes)
  const frozenErr = JSON.stringify(errA.entries.map((e) => e.snapshot.errorOffset))
  const errB = runSplitSuite(BAD_JSON + '{"type":"more"}\n', defaultSuiteSizes)
  check('历史错误偏移未变', JSON.stringify(errA.entries.map((e) => e.snapshot.errorOffset)) === frozenErr)
  const bytesA = enc.encode(BAD_JSON)
  const bytesB = enc.encode(BAD_JSON + '{"type":"more"}\n')
  check('历史错误偏移回映历史字节流', errA.entries.every((e) => e.snapshot.errorOffset !== null && e.snapshot.errorOffset < bytesA.length && bytesA[e.snapshot.errorOffset] === '{'.charCodeAt(0)))
  check('新错误偏移回映新字节流', errB.entries.every((e) => e.snapshot.errorOffset !== null && e.snapshot.errorOffset < bytesB.length))
  check('两次运行错误偏移各自独立稳定', errA.entries[0].snapshot.errorOffset === errB.entries[0].snapshot.errorOffset)
}

// ---------------------------------------------------------------- 8. UTF-8 状态与真实解码器交叉验证

section('8. utf8PendingLength / firstInvalidUtf8Offset 对照真实 TextDecoder')
{
  const rand = mulberry32(20261208)
  const pool = 'a1é温🌡️\u0000\u007fÿ狒'
  let pendingOk = true
  for (let iter = 0; iter < 300; iter++) {
    const len = Math.floor(rand() * 24)
    let s = ''
    for (let i = 0; i < len; i++) s += pool[Math.floor(rand() * pool.length)]
    const bytes = enc.encode(s)
    const k = Math.floor(rand() * (bytes.length + 1))
    const streamDec = new TextDecoder('utf-8')
    const emitted = streamDec.decode(bytes.slice(0, k), { stream: true })
    const realPending = k - enc.encode(emitted).length
    if (utf8PendingLength(bytes, k) !== realPending) {
      pendingOk = false
      console.log(`  pending 不符: k=${k} 期望 ${realPending} 实得 ${utf8PendingLength(bytes, k)}`)
      break
    }
  }
  check('utf8PendingLength 与流式解码器一致（300 随机切点）', pendingOk)

  let invalidOk = true
  for (let iter = 0; iter < 300; iter++) {
    const len = Math.floor(rand() * 24)
    const buf = new Uint8Array(len)
    for (let i = 0; i < len; i++) buf[i] = Math.floor(rand() * 256)
    const k = firstInvalidUtf8Offset(buf)
    const fatal = new TextDecoder('utf-8', { fatal: true })
    if (k === null) {
      // 无非法字节：要么整体可解码，要么仅末尾截断
      try {
        fatal.decode(buf)
      } catch {
        const pending = utf8PendingLength(buf, buf.length)
        try {
          new TextDecoder('utf-8', { fatal: true }).decode(buf.slice(0, buf.length - pending))
        } catch {
          invalidOk = false
          break
        }
      }
    } else {
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(buf.slice(0, k))
      } catch {
        invalidOk = false // k 之前必须干净
        break
      }
      let throws = false
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(buf)
      } catch {
        throws = true
      }
      if (!throws) {
        invalidOk = false // 全量必须报错
        break
      }
    }
  }
  check('firstInvalidUtf8Offset 与 fatal 解码器一致（300 随机缓冲）', invalidOk)
}

// ---------------------------------------------------------------- 9. 随机模糊

section('9. 随机输入模糊（结果不变 + 轨迹完整 + 跨切分一致）')
{
  const rand = mulberry32(80808)
  const chars = 'abé温🌡️"\\{},[]:0123456789.true falsnXY'
  let fuzzOk = true
  let fuzzDetail = ''
  for (let iter = 0; iter < 200 && fuzzOk; iter++) {
    const lineCount = 1 + Math.floor(rand() * 4)
    const lines: string[] = []
    for (let i = 0; i < lineCount; i++) {
      const kind = rand()
      if (kind < 0.15) {
        lines.push('') // 空行
      } else if (kind < 0.3) {
        let bad = ''
        const n = 1 + Math.floor(rand() * 6)
        for (let j = 0; j < n; j++) bad += chars[Math.floor(rand() * chars.length)]
        lines.push(bad) // 大概率非法 JSON 行
      } else {
        lines.push(JSON.stringify({ type: `t${i}`, v: Math.floor(rand() * 1000), s: chars.slice(0, Math.floor(rand() * 8)) }))
      }
    }
    let input = lines.join('\n')
    if (rand() < 0.7) input += '\n'
    const results = SIZES.map((size) => parseChunks(input, size))
    // 结果不变
    for (let i = 0; i < SIZES.length; i++) {
      const ref = referenceParse(input, SIZES[i])
      const r = results[i]
      if (JSON.stringify(r.records) !== JSON.stringify(ref.records) || r.error !== ref.error || r.decoded !== ref.decoded || r.trace.length !== ref.trace.length) {
        fuzzOk = false
        fuzzDetail = `iter ${iter} size ${SIZES[i]} 结果偏离参考实现`
        break
      }
    }
    // 跨切分终态一致
    if (fuzzOk && !results.every((r) => snapshotsEqual(snapshotOf(r), snapshotOf(results[0])))) {
      fuzzOk = false
      fuzzDetail = `iter ${iter} 跨切分终态分叉`
    }
    // 轨迹可定位
    if (fuzzOk) {
      const bytes = enc.encode(input)
      for (const r of results) {
        if (!r.trace.every((row) => locateTraceRow(row, bytes).matches)) {
          fuzzOk = false
          fuzzDetail = `iter ${iter} 轨迹行定位失败`
          break
        }
      }
    }
  }
  check('200 组随机输入全部通过', fuzzOk, fuzzDetail)
}

// ---------------------------------------------------------------- 汇总

console.log(`\n通过 ${passed} 项，失败 ${failed} 项`)
if (failures.length > 0) {
  console.log('失败明细：')
  for (const f of failures.slice(0, 40)) console.log(`  ✗ ${f}`)
  if (failures.length > 40) console.log(`  … 其余 ${failures.length - 40} 项从略`)
  process.exit(1)
}
console.log('全部验证通过。')
