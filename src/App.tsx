import { useMemo, useRef, useState } from 'react'
import { Binary, Braces, Bug, Check, CircleAlert, Eraser, FileCode2, FlaskConical, History, ListTree, Play, RotateCcw, Scissors, Terminal } from 'lucide-react'
import { hexOf, locateTraceRow, parseChunks, recoveryViewOf, runSplitSuite, sampleInput } from './domain'
import type { TraceRow } from './domain'

const tabs = [
  { id: 'grammar', label: '协议语法', icon: Braces },
  { id: 'chunks', label: '输入切片', icon: Scissors },
  { id: 'trace', label: '状态机轨迹', icon: ListTree },
  { id: 'bytes', label: '字节定位', icon: Binary },
  { id: 'recovery', label: '错误恢复', icon: Bug },
  { id: 'properties', label: '属性测试', icon: FlaskConical },
  { id: 'history', label: '运行历史', icon: History },
]

type RunRecord = {
  id: number
  input: string
  chunkSize: number
  totalBytes: number
  frames: number
  error: string | null
  errorOffset: number | null
  suiteAgree: boolean
}

const encoder = new TextEncoder()
const BYTE_VIEW_LIMIT = 768

export function App() {
  const [active, setActive] = useState('chunks')
  const [input, setInput] = useState(sampleInput)
  const [chunkSize, setChunkSize] = useState(5)
  const [tested, setTested] = useState(true)
  const [selectedRow, setSelectedRow] = useState<number | null>(null)
  const [traceCleared, setTraceCleared] = useState(false)
  const nextRunId = useRef(2)
  const [history, setHistory] = useState<RunRecord[]>(() => {
    const first = parseChunks(sampleInput, 5)
    return [{ id: 1, input: sampleInput, chunkSize: 5, totalBytes: encoder.encode(sampleInput).length, frames: first.records.length, error: first.error, errorOffset: first.errorOffset, suiteAgree: runSplitSuite(sampleInput).agree }]
  })

  const result = useMemo(() => parseChunks(input, chunkSize), [input, chunkSize])
  const inputBytes = useMemo(() => encoder.encode(input), [input])
  const suite = useMemo(() => runSplitSuite(input), [input])
  const recovery = useMemo(() => recoveryViewOf(result, inputBytes), [result, inputBytes])
  const selected: TraceRow | null = selectedRow !== null && tested && !traceCleared ? result.trace[selectedRow] ?? null : null
  const located = useMemo(() => (selected ? locateTraceRow(selected, inputBytes) : null), [selected, inputBytes])

  function runParse() {
    setTested(true)
    setTraceCleared(false)
    setSelectedRow(null)
    // 历史只追加：本次运行的结果不覆盖任何既有记录
    setHistory((runs) => [...runs, { id: nextRunId.current++, input, chunkSize, totalBytes: inputBytes.length, frames: result.records.length, error: result.error, errorOffset: result.errorOffset, suiteAgree: suite.agree }])
  }

  function loadRun(run: RunRecord) {
    setInput(run.input)
    setChunkSize(run.chunkSize)
    setTested(true)
    setTraceCleared(false)
    setSelectedRow(null)
  }

  function editInput(value: string) {
    setInput(value)
    setTested(false)
    setSelectedRow(null)
  }

  function loadTruncated() {
    setInput('{"type":"hello","text":"跨块 UTF-8 🌡️"}\n{"type":"metric","value":23.4}')
    setTested(false)
    setSelectedRow(null)
  }

  const hex = (n: number) => `0x${n.toString(16).padStart(2, '0')}`

  return <main className="console-shell">
    <header className="console-top"><div className="console-brand"><span className="brand-glyph"><Terminal size={18} /></span><div><b>Chunk Protocol Workbench</b><small>STREAM PARSER / SESSION 8F2A</small></div></div><div className="top-right"><span className="build-state"><i />local fixture</span><span className="top-sep" /> UTF-8 · JSONL <button className="icon-btn" aria-label="重置样例" onClick={() => { setInput(sampleInput); setTested(true); setSelectedRow(null) }}><RotateCcw size={15} /></button></div></header>
    <div className="console-layout">
      <aside className="console-sidebar"><div className="side-label">PARSER PIPELINE</div><nav>{tabs.map(({ id, label, icon: Icon }) => <button key={id} onClick={() => { setActive(id); document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'center' }) }} className={active === id ? 'side-item active' : 'side-item'}><Icon size={16} /><span>{label}</span>{id === 'properties' && suite.agree && <Check size={14} className="side-ok" />}</button>)}</nav><div className="side-info"><span>PROTOCOL</span><b>NDJSON / v1</b><small>one UTF-8 JSON value per line</small><div className="side-divider"/><span>BOUNDS</span><b>chunk size 1–64 bytes</b><small>input ≤ 8 KB / trace retained</small></div></aside>
      <section className="console-main"><div className="console-title"><div><div className="kicker">WORKSPACE / {active.toUpperCase()}</div><h1>任意切块解析器</h1><p>改变字节边界，结果应与一次性输入保持一致。</p></div><button className="run-button" onClick={runParse}><Play size={14} fill="currentColor"/>解析输入</button></div>
        <div className="editor-grid"><section id="chunks" className="console-panel input-panel"><div className="panel-bar"><span><FileCode2 size={15}/>输入字节流</span><span>{inputBytes.length} bytes</span></div><textarea aria-label="输入协议数据" value={input} onChange={(event) => editInput(event.target.value)} spellCheck={false}/><div className="editor-controls"><label>每块字节数 <input type="range" min="1" max="16" value={chunkSize} onChange={(event) => { setChunkSize(Number(event.target.value)); setSelectedRow(null) }}/><b>{chunkSize} B</b></label><button onClick={loadTruncated}>载入截断样例</button></div><div className="byte-ruler">{Array.from({ length: Math.min(24, inputBytes.length) }, (_, index) => <span key={index} className={index % chunkSize === 0 ? 'chunk-start' : ''}>{index.toString(16).padStart(2, '0')}</span>)}</div></section>
          <section id="recovery" className="console-panel output-panel"><div className="panel-bar"><span><Braces size={15}/>解析结果</span><span className={result.error ? 'parse-badge error' : 'parse-badge'}>{result.error ? 'INCOMPLETE' : 'VALID'}</span></div><div className="result-count"><strong>{result.records.length.toString().padStart(2, '0')}</strong><span>complete records</span><b>{result.error ? <CircleAlert size={15}/> : <Check size={15}/>}</b></div><pre>{result.records.length ? JSON.stringify(result.records, null, 2) : <span className="placeholder">等待完整记录</span>}</pre>{result.error && <div className="parse-error"><CircleAlert size={15}/><span>{result.error}</span></div>}
            <div className="recovery-block"><div className="recovery-title"><Bug size={12}/>错误恢复缓冲 · 独立于轨迹显示（清屏不清缓冲）</div>
              {result.error ? <>
                <div className="recovery-row"><span>错误偏移</span><b>{hex(result.errorOffset!)} ({result.errorOffset}) · 区间 [{result.errorRange![0]}, {result.errorRange![1]})</b></div>
                <div className="recovery-row"><span>恢复缓冲</span><b>[{recovery.start}, {recovery.end}) · {recovery.end - recovery.start} B · 解码器挂起 {recovery.pendingBytes} B</b></div>
                <div className="recovery-row"><span>缓冲字节</span><b title={recovery.hex}>{recovery.hex ? (recovery.hex.length > 72 ? `${recovery.hex.slice(0, 72)}…` : recovery.hex) : '—'}</b></div>
                <div className="recovery-row"><span>缓冲文本</span><b title={recovery.text}>{recovery.text ? (recovery.text.length > 48 ? `${recovery.text.slice(0, 48)}…` : recovery.text) : '—'}</b></div>
              </> : <div className="recovery-row"><span>状态</span><b>缓冲已排空 [{recovery.start}, {recovery.end}) · 无需恢复</b></div>}
            </div></section></div>
        <section id="trace" className="console-panel trace-panel"><div className="panel-bar"><span><ListTree size={15}/>状态机轨迹 · 每块前后快照</span><span className="trace-actions"><button onClick={() => setTraceCleared(true)} disabled={traceCleared || !tested}><Eraser size={11}/>清除显示</button><button onClick={() => setTraceCleared(false)} disabled={!traceCleared}>恢复显示</button></span></div>
          <div className="trace-head"><span>RANGE</span><span>BYTES</span><span>BUFFER</span><span>FRAMES</span><span>UTF-8</span><span>STATE</span><span>OUTPUT</span></div>
          <div className="trace-body">{tested && !traceCleared && result.trace.map((row, index) => <button type="button" className={selectedRow === index ? 'trace-row selected' : 'trace-row'} key={`${row.offset}-${index}`} onClick={() => setSelectedRow(selectedRow === index ? null : index)}><span>{row.offset.toString(16).padStart(4, '0')}–{row.sliceEnd.toString(16).padStart(4, '0')}</span><span>{row.bytes}</span><span>{row.bufferBefore}→{row.bufferAfter}</span><span>{row.framesBefore}→{row.framesAfter}</span><span title={row.decoder.pendingHexAfter ? `挂起字节 ${row.decoder.pendingHexAfter}` : '无挂起字节'}>{row.decoder.pendingBefore}→{row.decoder.pendingAfter}{row.decoder.pendingAfter > 0 ? ' ⏸' : ''}</span><span className={row.state.includes('ERROR') || row.state.includes('TRUNCATED') ? 'state-warn' : 'state-ok'}>{row.state}</span><span>{row.output}</span></button>)}
            {tested && traceCleared && <div className="trace-empty">轨迹显示已清除（仅显示层）· 错误恢复缓冲仍保留 {recovery.end - recovery.start} B，见「错误恢复」面板</div>}
            {!tested && <div className="trace-empty">输入已修改 · 点击「解析输入」重新运行并归档本次切分测试</div>}</div>
          {selected && located && <div className="trace-detail"><span>行 #{selected.index} · 切片 [{located.start}, {located.end}) · {selected.bytes} B</span><span className="trace-detail-hex" title={selected.sliceHex || '(空切片)'}>原始字节 {selected.sliceHex || '—'}</span><span className={located.matches ? 'state-ok' : 'state-warn'}>{located.matches ? '✓ 定位到相同字节区间' : '✗ 定位不一致'}</span></div>}</section>
        <section id="bytes" className="console-panel byte-panel"><div className="panel-bar"><span><Binary size={15}/>字节流定位</span><span>{inputBytes.length} bytes · 每块 {chunkSize} B</span></div>
          <div className="byte-legend"><span><i className="sw edge"/>块边界</span><span><i className="sw row"/>选中行区间</span><span><i className="sw err"/>错误区间</span>{inputBytes.length > BYTE_VIEW_LIMIT && <span>仅显示前 {BYTE_VIEW_LIMIT} B</span>}</div>
          <div className="byte-grid">{Array.from(inputBytes.slice(0, BYTE_VIEW_LIMIT), (byte, index) => {
            const inRow = located !== null && index >= located.start && index < located.end
            const inErr = result.errorRange !== null && index >= result.errorRange[0] && index < result.errorRange[1]
            const cls = `byte${index % chunkSize === 0 ? ' edge' : ''}${inRow ? ' in-row' : ''}${inErr ? ' in-err' : ''}`
            return <span key={index} className={cls} title={`${hex(index)} (${index})`}>{byte.toString(16).padStart(2, '0')}</span>
          })}</div>
          <div className="byte-status"><span>{located && selected ? `选中行 #${selected.index} → 字节区间 [${located.start}, ${located.end}) ${located.matches ? '✓ 与轨迹记录一致' : '✗ 不一致'}` : '在「状态机轨迹」中选择一行以定位其字节区间'}</span>{result.errorRange && result.errorOffset !== null && <span className="err">错误区间 [{result.errorRange[0]}, {result.errorRange[1]}) · 偏移 {hex(result.errorOffset)}</span>}</div></section>
        <div className="lower-grid"><section id="properties" className="console-panel property-panel"><div className="panel-bar"><span><FlaskConical size={15}/>切分不变性 · 终态快照对照</span><span>{suite.agree ? 'ALL PARTITIONS AGREE' : 'DIVERGENCE'}</span></div><p>同一字节流按不同边界送入，逐项对照终态快照（帧数 / 稳定错误偏移 / 恢复缓冲起点）。</p><div className="property-list">{suite.entries.map((entry) => <div key={entry.size}><span>{entry.size} B chunks</span><i style={{ width: `${Math.min(100, entry.result.trace.length * 7)}%` }}/><b className={entry.result.error ? 'bad' : 'good'}>{entry.result.error ? `ERR@${hex(entry.snapshot.errorOffset ?? 0)}` : `${entry.snapshot.frames} records`}</b></div>)}</div></section><section id="grammar" className="console-panel grammar-panel"><div className="panel-bar"><span><Braces size={15}/>帧约定</span><span>JSON LINES</span></div><div className="grammar-row"><code>record</code><span>UTF-8 bytes → newline → JSON value</span></div><div className="grammar-row"><code>escape</code><span>quote, slash and control escapes are JSON-decoded</span></div><div className="grammar-row"><code>eof</code><span>non-empty tail remains incomplete until delimiter</span></div><div className="grammar-note">属性结论只对当前有限样例与列出的切分大小成立。</div></section></div>
        <section id="history" className="console-panel history-panel"><div className="panel-bar"><span><History size={15}/>运行历史</span><span>仅追加 · 新运行不覆盖历史结果</span></div>
          <div className="history-head"><span>RUN</span><span>BYTES</span><span>CHUNK</span><span>结果</span><span>切分对照</span><span /></div>
          <div className="history-body">{history.map((run) => <div className="history-row" key={run.id}><span>#{run.id.toString().padStart(2, '0')}</span><span>{run.totalBytes} B</span><span>{run.chunkSize} B</span><span className={run.error ? 'state-warn' : 'state-ok'}>{run.error ? `ERR@${hex(run.errorOffset ?? 0)}` : `${run.frames} records`}</span><span>{run.suiteAgree ? '一致 ✓' : '分叉 ✗'}</span><button onClick={() => loadRun(run)}>载入</button></div>)}</div></section>
        <footer className="console-footer"><span>{active === 'grammar' ? '协议语法视图' : active === 'recovery' ? '错误恢复视图' : '解析器状态已本地计算'}</span><span>{suite.agree ? 'partition invariance: pass' : 'partition invariance: fail'} · {inputBytes.length} bytes · {result.trace.length} trace rows</span></footer>
      </section>
    </div>
  </main>
}
