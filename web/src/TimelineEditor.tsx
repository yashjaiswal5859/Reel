import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Film,
  Loader2,
  Pause,
  Play,
  Plus,
  Redo2,
  RefreshCw,
  Scissors,
  Sparkles,
  Trash2,
  Undo2,
  Wand2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { api, ManualTimelineSelection, SceneCard, StoredTranscript } from './api'

interface TimelineEditorProps {
  jobID: string
  stage: string
  inputKey?: string
  localVideoUrl?: string
  durationSec: number
  transcript: StoredTranscript | null
  scenes: SceneCard[]
  onConfirmed: () => void
  onRefineScene: (sceneID: string, refinePrompt: string) => Promise<void>
  onReRender: () => Promise<void>
  busyScene: string | null
  rerendering: boolean
}

const MODE_COLORS: Record<string, string> = {
  presenter_only: '#334155',
  split_screen: '#4f46e5',
  full_animation: '#9333ea',
  picture_in_picture: '#0d9488',
}

export function TimelineEditor({
  jobID,
  stage,
  inputKey,
  localVideoUrl,
  durationSec,
  transcript,
  scenes,
  onConfirmed,
  onRefineScene,
  onReRender,
  busyScene,
  rerendering,
}: TimelineEditorProps) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const timelineRef = useRef<HTMLDivElement>(null)

  const [currentTime, setCurrentTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [videoDur, setVideoDur] = useState(durationSec || 0)
  const [zoom, setZoom] = useState(1)
  const [filmstrip, setFilmstrip] = useState<string[]>([])
  const [previewMode, setPreviewMode] = useState<'raw' | 'final'>('raw')

  // Manual cutaway selections (starts empty!) + Undo/Redo history
  const [selections, setSelections] = useState<ManualTimelineSelection[]>([])
  const [undoStack, setUndoStack] = useState<ManualTimelineSelection[][]>([])
  const [redoStack, setRedoStack] = useState<ManualTimelineSelection[][]>([])
  const [selectedSelIdx, setSelectedSelIdx] = useState<number | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [localError, setLocalError] = useState('')

  // Post-generation scene refinement
  const [selectedSceneID, setSelectedSceneID] = useState<string | null>(null)
  const [refineText, setRefineText] = useState('')

  // Drag / Trim state
  const [dragState, setDragState] = useState<{
    idx: number
    kind: 'move' | 'trim-left' | 'trim-right'
    startX: number
    origStart: number
    origEnd: number
  } | null>(null)

  const effectiveDur = useMemo(() => {
    const tDur = transcript?.transcript.duration || 0
    return Math.max(videoDur, durationSec, tDur, 1)
  }, [videoDur, durationSec, transcript])

  const rawVideoSrc = useMemo(() => {
    if (localVideoUrl) return localVideoUrl
    if (!jobID) return ''
    const filename = inputKey ? inputKey.split('/').pop() || 'input.mp4' : 'input.mp4'
    return `/api/v1/jobs/${encodeURIComponent(jobID)}/assets/${encodeURIComponent(filename)}`
  }, [localVideoUrl, jobID, inputKey])

  const finalVideoSrc = useMemo(() => (jobID ? `${api.downloadUrl(jobID)}#t=0.01` : ''), [jobID])
  const activeVideoSrc = previewMode === 'final' && stage === 'completed' ? finalVideoSrc : rawVideoSrc

  useEffect(() => {
    if (stage === 'completed') {
      setPreviewMode('final')
    } else {
      setPreviewMode('raw')
    }
  }, [stage])

  // 60fps playhead sync whenever video is playing
  useEffect(() => {
    if (!playing) return
    let raf = 0
    const tick = () => {
      if (videoRef.current) {
        setCurrentTime(videoRef.current.currentTime)
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [playing])

  // Generate filmstrip thumbnails from raw video once metadata loads
  useEffect(() => {
    if (!rawVideoSrc || videoDur <= 0) return
    let cancelled = false
    const probe = document.createElement('video')
    probe.src = rawVideoSrc
    probe.muted = true
    probe.crossOrigin = 'anonymous'

    const capture = async () => {
      await new Promise<void>((res) => {
        probe.onloadeddata = () => res()
        probe.onerror = () => res()
      })
      if (cancelled || !probe.videoWidth) return
      const count = 10
      const canvas = document.createElement('canvas')
      canvas.width = 96
      canvas.height = Math.max(54, Math.round((96 * probe.videoHeight) / probe.videoWidth))
      const ctx = canvas.getContext('2d')
      if (!ctx) return

      const frames: string[] = []
      for (let i = 0; i < count; i++) {
        if (cancelled) return
        probe.currentTime = Math.min(videoDur - 0.05, (i + 0.5) * (videoDur / count))
        await new Promise<void>((res) => {
          probe.onseeked = () => res()
        })
        ctx.drawImage(probe, 0, 0, canvas.width, canvas.height)
        frames.push(canvas.toDataURL('image/jpeg', 0.6))
      }
      if (!cancelled) setFilmstrip(frames)
    }
    capture()
    return () => {
      cancelled = true
      probe.src = ''
    }
  }, [rawVideoSrc, videoDur])

  const seekTo = (sec: number) => {
    const clamped = Math.max(0, Math.min(effectiveDur, sec))
    setCurrentTime(clamped)
    if (videoRef.current) {
      videoRef.current.currentTime = clamped
    }
  }

  const togglePlay = () => {
    const v = videoRef.current
    if (!v) return
    if (v.paused) {
      v.play().catch(() => {})
    } else {
      v.pause()
    }
  }

  const commitSelections = (next: ManualTimelineSelection[]) => {
    setUndoStack((u) => [...u.slice(-24), selections])
    setRedoStack([])
    setSelections(next)
  }

  const handleUndo = () => {
    if (undoStack.length === 0) return
    const prev = undoStack[undoStack.length - 1]
    setRedoStack((r) => [...r, selections])
    setUndoStack((u) => u.slice(0, -1))
    setSelections(prev)
  }

  const handleRedo = () => {
    if (redoStack.length === 0) return
    const next = redoStack[redoStack.length - 1]
    setUndoStack((u) => [...u, selections])
    setRedoStack((r) => r.slice(0, -1))
    setSelections(next)
  }

  const addSelectionAt = (start: number, end: number, defaultPrompt = '') => {
    const s = Number(Math.max(0, start).toFixed(2))
    const e = Number(Math.min(effectiveDur, Math.max(s + 0.5, end)).toFixed(2))
    const nextItem: ManualTimelineSelection = {
      id: `sel-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      start_sec: s,
      end_sec: e,
      display_mode: 'split_screen',
      prompt: defaultPrompt,
    }
    const updated = [...selections, nextItem].sort((a, b) => a.start_sec - b.start_sec)
    commitSelections(updated)
    setSelectedSelIdx(updated.findIndex((x) => x.id === nextItem.id))
  }

  const splitSelectedAtPlayhead = () => {
    if (selectedSelIdx === null || !selections[selectedSelIdx]) return
    const sel = selections[selectedSelIdx]
    if (currentTime <= sel.start_sec + 0.25 || currentTime >= sel.end_sec - 0.25) return
    const t = Number(currentTime.toFixed(2))
    const left: ManualTimelineSelection = { ...sel, end_sec: t }
    const right: ManualTimelineSelection = {
      ...sel,
      id: `sel-${Date.now()}-split`,
      start_sec: t,
    }
    const updated = selections.flatMap((item, i) => (i === selectedSelIdx ? [left, right] : [item]))
    commitSelections(updated)
  }

  const updateSelection = (idx: number, patch: Partial<ManualTimelineSelection>) => {
    commitSelections(selections.map((item, i) => (i === idx ? { ...item, ...patch } : item)))
  }

  const removeSelection = (idx: number) => {
    commitSelections(selections.filter((_, i) => i !== idx))
    setSelectedSelIdx(null)
  }

  // Handle mouse drag for move & trim
  useEffect(() => {
    if (!dragState) return
    const onMove = (e: MouseEvent) => {
      if (!timelineRef.current) return
      const width = timelineRef.current.clientWidth || 1
      const deltaSec = ((e.clientX - dragState.startX) / width) * effectiveDur
      const dur = dragState.origEnd - dragState.origStart

      setSelections((prev) =>
        prev.map((item, i) => {
          if (i !== dragState.idx) return item
          if (dragState.kind === 'move') {
            const ns = Math.max(0, Math.min(effectiveDur - dur, dragState.origStart + deltaSec))
            return { ...item, start_sec: Number(ns.toFixed(2)), end_sec: Number((ns + dur).toFixed(2)) }
          }
          if (dragState.kind === 'trim-left') {
            const ns = Math.max(0, Math.min(item.end_sec - 0.4, dragState.origStart + deltaSec))
            return { ...item, start_sec: Number(ns.toFixed(2)) }
          }
          const ne = Math.min(effectiveDur, Math.max(item.start_sec + 0.4, dragState.origEnd + deltaSec))
          return { ...item, end_sec: Number(ne.toFixed(2)) }
        }),
      )
    }
    const onUp = () => setDragState(null)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [dragState, effectiveDur])

  const handleTimelineClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!timelineRef.current) return
    const rect = timelineRef.current.getBoundingClientRect()
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    seekTo(pct * effectiveDur)
  }

  const handleConfirmTimeline = async () => {
    setLocalError('')
    setConfirming(true)
    try {
      await api.confirmTimeline(jobID, selections)
      onConfirmed()
    } catch (e) {
      setLocalError((e as Error).message)
    } finally {
      setConfirming(false)
    }
  }

  const activeSubtitle = useMemo(() => {
    if (!transcript?.transcript.segments) return ''
    const seg = transcript.transcript.segments.find(
      (s) => currentTime >= s.start && currentTime <= s.end,
    )
    return seg?.text || ''
  }, [transcript, currentTime])

  const hasSubtitles = Boolean(transcript && transcript.transcript.segments.length > 0)
  const isSelecting = scenes.length === 0
  const isAwaitingConfirm = stage === 'awaiting_timeline'
  const activeScene = scenes.find((s) => s.scene_id === selectedSceneID) || null
  const playheadPct = (currentTime / effectiveDur) * 100

  const ticks = useMemo(() => {
    const step = effectiveDur <= 15 ? 2 : effectiveDur <= 60 ? 5 : 10
    const out: number[] = []
    for (let t = 0; t <= effectiveDur; t += step) out.push(t)
    return out
  }, [effectiveDur])

  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
        <h2 className="card-title" style={{ margin: 0 }}>
          <Film size={18} /> Timeline Studio
        </h2>

        <div className="row" style={{ gap: 8 }}>
          {stage === 'completed' && (
            <button className="btn" onClick={() => setPreviewMode((m) => (m === 'final' ? 'raw' : 'final'))}>
              {previewMode === 'final' ? 'Preview Raw Video' : 'Preview Final MP4'}
            </button>
          )}
          <span className="muted" style={{ fontVariantNumeric: 'tabular-nums' }}>
            {currentTime.toFixed(2)}s / {effectiveDur.toFixed(2)}s
          </span>
        </div>
      </div>

      {localError && <div className="alert-err">{localError}</div>}

      <div className="nle-studio">
        {/* Synced Raw / Final Video Player */}
        <div className="nle-viewport">
          <video
            ref={videoRef}
            src={activeVideoSrc}
            controls
            playsInline
            onLoadedMetadata={(e) => {
              if (e.currentTarget.duration && isFinite(e.currentTarget.duration)) {
                setVideoDur(e.currentTarget.duration)
              }
            }}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
            onSeeked={(e) => setCurrentTime(e.currentTarget.currentTime)}
          />
          {previewMode === 'raw' && activeSubtitle && (
            <div className="nle-sub-overlay">{activeSubtitle}</div>
          )}
        </div>

        {/* Right Panel: Toolbar + Multi-Track Timeline + Inspector */}
        <div style={{ display: 'grid', gap: 10, minWidth: 0 }}>
          {/* NLE Transport & Edit Toolbar */}
          <div className="nle-toolbar">
            <button className="btn btn-primary" onClick={togglePlay}>
              {playing ? <Pause size={14} /> : <Play size={14} />}
              {playing ? 'Pause' : 'Play'}
            </button>
            <button className="btn" disabled={undoStack.length === 0} onClick={handleUndo} title="Undo">
              <Undo2 size={14} />
            </button>
            <button className="btn" disabled={redoStack.length === 0} onClick={handleRedo} title="Redo">
              <Redo2 size={14} />
            </button>
            {isSelecting && (
              <>
                <button className="btn" disabled={selectedSelIdx === null} onClick={splitSelectedAtPlayhead} title="Split at playhead">
                  <Scissors size={14} /> Split
                </button>
                <button className="btn" onClick={() => addSelectionAt(currentTime, currentTime + 3)}>
                  <Plus size={14} /> Add Cutaway (3s)
                </button>
              </>
            )}
            <div style={{ flex: 1 }} />
            <button className="btn" onClick={() => setZoom((z) => Math.max(1, Number((z - 0.5).toFixed(1))))} title="Zoom Out">
              <ZoomOut size={14} />
            </button>
            <span className="muted" style={{ minWidth: 32, textAlign: 'center' }}>{zoom}x</span>
            <button className="btn" onClick={() => setZoom((z) => Math.min(4, Number((z + 0.5).toFixed(1))))} title="Zoom In">
              <ZoomIn size={14} />
            </button>
          </div>

          {/* Scrollable Zoomable Multi-Track Timeline */}
          <div className="nle-timeline-scroll">
            <div
              ref={timelineRef}
              className="nle-timeline-canvas"
              style={{ width: `${zoom * 100}%` }}
            >
              {/* Ruler */}
              <div className="nle-ruler" onClick={handleTimelineClick}>
                {ticks.map((t) => (
                  <span key={t} className="nle-tick" style={{ left: `${(t / effectiveDur) * 100}%` }}>
                    {t}s
                  </span>
                ))}
              </div>

              {/* Track 1: Raw Video (Filmstrip) */}
              <div className="nle-track-label">
                <span>Track 1 · Raw Video</span>
                <span>{effectiveDur.toFixed(1)}s</span>
              </div>
              <div className="nle-track" onClick={handleTimelineClick}>
                {filmstrip.length > 0 ? (
                  <div className="nle-track-filmstrip">
                    {filmstrip.map((src, i) => (
                      <img key={i} src={src} alt="" />
                    ))}
                  </div>
                ) : (
                  <div style={{ padding: '12px 10px', fontSize: 12, color: 'var(--muted)' }}>
                    Raw Presenter Video ({effectiveDur.toFixed(1)}s)
                  </div>
                )}
              </div>

              {/* Track 2: Subtitles */}
              <div className="nle-track-label">
                <span>Track 2 · Subtitles</span>
                <span>{hasSubtitles ? `${transcript?.transcript.segments.length} segments (click to seek)` : 'Generating...'}</span>
              </div>
              <div className="nle-track" onClick={handleTimelineClick}>
                {!hasSubtitles ? (
                  <div className="nle-sub-waiting">
                    <Loader2 size={14} className="spin" />
                    Please wait a few seconds till subtitle generation is complete...
                  </div>
                ) : (
                  transcript?.transcript.segments.map((seg, i) => {
                    const left = (seg.start / effectiveDur) * 100
                    const width = Math.max(2, ((seg.end - seg.start) / effectiveDur) * 100)
                    return (
                      <div
                        key={i}
                        className="nle-clip"
                        onClick={(e) => {
                          e.stopPropagation()
                          seekTo(seg.start)
                        }}
                        title={`${seg.start.toFixed(1)}s–${seg.end.toFixed(1)}s: ${seg.text}`}
                        style={{
                          left: `${left}%`,
                          width: `${width}%`,
                          background: '#1e293b',
                          border: '1px solid #475569',
                          cursor: 'pointer',
                        }}
                      >
                        {seg.text}
                      </div>
                    )
                  })
                )}
              </div>

              {/* Track 3: AI Animation Cutaways (initially empty!) */}
              <div className="nle-track-label">
                <span>Track 3 · AI Animation Cutaways</span>
                <span>{isSelecting ? (selections.length === 0 ? 'Empty — raw video only' : `${selections.length} selected`) : `${scenes.length} scenes`}</span>
              </div>
              <div className="nle-track" onClick={handleTimelineClick}>
                {isSelecting
                  ? selections.map((sel, idx) => {
                      const left = (sel.start_sec / effectiveDur) * 100
                      const width = Math.max(2.5, ((sel.end_sec - sel.start_sec) / effectiveDur) * 100)
                      return (
                        <div
                          key={sel.id || idx}
                          className={`nle-clip ${selectedSelIdx === idx ? 'selected' : ''}`}
                          style={{
                            left: `${left}%`,
                            width: `${width}%`,
                            background: MODE_COLORS[sel.display_mode] || '#4f46e5',
                          }}
                          onClick={(e) => {
                            e.stopPropagation()
                            setSelectedSelIdx(idx)
                            seekTo(sel.start_sec)
                          }}
                          onMouseDown={(e) => {
                            e.stopPropagation()
                            setSelectedSelIdx(idx)
                            setDragState({
                              idx,
                              kind: 'move',
                              startX: e.clientX,
                              origStart: sel.start_sec,
                              origEnd: sel.end_sec,
                            })
                          }}
                        >
                          <div
                            className="nle-trim-handle left"
                            onMouseDown={(e) => {
                              e.stopPropagation()
                              setDragState({
                                idx,
                                kind: 'trim-left',
                                startX: e.clientX,
                                origStart: sel.start_sec,
                                origEnd: sel.end_sec,
                              })
                            }}
                          />
                          <span style={{ padding: '0 4px', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {sel.prompt || sel.display_mode}
                          </span>
                          <div
                            className="nle-trim-handle right"
                            onMouseDown={(e) => {
                              e.stopPropagation()
                              setDragState({
                                idx,
                                kind: 'trim-right',
                                startX: e.clientX,
                                origStart: sel.start_sec,
                                origEnd: sel.end_sec,
                              })
                            }}
                          />
                        </div>
                      )
                    })
                  : scenes.map((sc) => {
                      const left = (sc.start_sec / effectiveDur) * 100
                      const width = Math.max(2, ((sc.end_sec - sc.start_sec) / effectiveDur) * 100)
                      const mode = sc.display_mode || 'split_screen'
                      return (
                        <div
                          key={sc.scene_id}
                          className={`nle-clip ${selectedSceneID === sc.scene_id ? 'selected' : ''}`}
                          style={{
                            left: `${left}%`,
                            width: `${width}%`,
                            background: MODE_COLORS[mode] || '#4f46e5',
                            cursor: 'pointer',
                          }}
                          onClick={(e) => {
                            e.stopPropagation()
                            setSelectedSceneID(sc.scene_id)
                            seekTo(sc.start_sec)
                          }}
                        >
                          #{sc.index} {mode === 'presenter_only' ? 'Raw' : mode}
                        </div>
                      )
                    })}
              </div>

              {/* Global Synced Playhead */}
              <div className="nle-playhead" style={{ left: `${playheadPct}%` }} />
            </div>
          </div>

          {/* Selection Inspector & Generate CTA */}
          {isSelecting && (
            <div style={{ background: 'var(--surface-2)', padding: 12, borderRadius: 10, border: '1px solid var(--border)', display: 'grid', gap: 10 }}>
              {hasSubtitles && isAwaitingConfirm && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <span className="muted" style={{ alignSelf: 'center' }}>Animate subtitle line:</span>
                  {transcript?.transcript.segments.map((seg, i) => (
                    <button
                      key={i}
                      className="btn"
                      style={{ padding: '3px 8px', fontSize: 11 }}
                      onClick={() => addSelectionAt(seg.start, seg.end, seg.text)}
                    >
                      + {seg.start.toFixed(1)}s–{seg.end.toFixed(1)}s
                    </button>
                  ))}
                </div>
              )}

              {selectedSelIdx !== null && selections[selectedSelIdx] && (
                <div style={{ display: 'grid', gap: 8 }}>
                  <div style={{ display: 'grid', gridTemplateColumns: '95px 95px 1fr auto', gap: 8, alignItems: 'end' }}>
                    <label className="muted">
                      Start (s)
                      <input
                        className="input"
                        style={{ width: '100%', marginTop: 4 }}
                        type="number"
                        step="0.2"
                        min={0}
                        max={effectiveDur}
                        value={selections[selectedSelIdx].start_sec}
                        onChange={(e) => updateSelection(selectedSelIdx, { start_sec: Number(e.target.value) })}
                      />
                    </label>
                    <label className="muted">
                      End (s)
                      <input
                        className="input"
                        style={{ width: '100%', marginTop: 4 }}
                        type="number"
                        step="0.2"
                        min={0.5}
                        max={effectiveDur}
                        value={selections[selectedSelIdx].end_sec}
                        onChange={(e) => updateSelection(selectedSelIdx, { end_sec: Number(e.target.value) })}
                      />
                    </label>
                    <label className="muted">
                      Display Mode
                      <select
                        className="select"
                        style={{ width: '100%', marginTop: 4 }}
                        value={selections[selectedSelIdx].display_mode}
                        onChange={(e) =>
                          updateSelection(selectedSelIdx, {
                            display_mode: e.target.value as ManualTimelineSelection['display_mode'],
                          })
                        }
                      >
                        <option value="split_screen">Split Screen</option>
                        <option value="full_animation">Full Animation</option>
                        <option value="picture_in_picture">Picture-in-Picture</option>
                      </select>
                    </label>
                    <button className="btn btn-danger" onClick={() => removeSelection(selectedSelIdx)}>
                      <Trash2 size={14} />
                    </button>
                  </div>

                  <textarea
                    className="textarea"
                    rows={2}
                    placeholder="Prompt for AI animation in this range..."
                    value={selections[selectedSelIdx].prompt}
                    onChange={(e) => updateSelection(selectedSelIdx, { prompt: e.target.value })}
                  />
                </div>
              )}

              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span className="muted">
                  {isAwaitingConfirm
                    ? 'Subtitles ready! Add cutaway ranges above or click Generate to render.'
                    : 'Waiting for subtitle generation to finish before generating cutaways...'}
                </span>
                <button
                  className="btn btn-primary"
                  disabled={!isAwaitingConfirm || confirming}
                  onClick={handleConfirmTimeline}
                >
                  <Sparkles size={14} />
                  {confirming
                    ? 'Starting...'
                    : `Generate ${selections.length} Clip${selections.length === 1 ? '' : 's'} & Render`}
                </button>
              </div>
            </div>
          )}

          {/* Post-generation Prompt Refinement */}
          {!isSelecting && activeScene && (
            <div style={{ background: 'var(--surface-2)', padding: 12, borderRadius: 10, border: '1px solid var(--border)', display: 'grid', gap: 8 }}>
              <div className="row">
                <strong style={{ fontSize: 13 }}>
                  Scene #{activeScene.index} ({activeScene.start_sec.toFixed(1)}s–{activeScene.end_sec.toFixed(1)}s · {activeScene.display_mode || 'split_screen'})
                </strong>
                <button className="btn btn-primary" disabled={rerendering} onClick={onReRender}>
                  <RefreshCw size={14} /> {rerendering ? 'Re-rendering...' : 'Re-render Final Video'}
                </button>
              </div>
              {activeScene.display_mode !== 'presenter_only' && (
                <div className="row" style={{ gap: 8 }}>
                  <input
                    className="input"
                    style={{ flex: 1 }}
                    placeholder="Follow-up prompt for this clip (e.g. 'make the monkey wear sunglasses')..."
                    value={refineText}
                    onChange={(e) => setRefineText(e.target.value)}
                  />
                  <button
                    className="btn"
                    disabled={busyScene === activeScene.scene_id || !refineText.trim()}
                    onClick={async () => {
                      await onRefineScene(activeScene.scene_id, refineText.trim())
                      setRefineText('')
                    }}
                  >
                    <Wand2 size={14} /> {busyScene === activeScene.scene_id ? 'Updating...' : 'Apply & Regenerate'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
