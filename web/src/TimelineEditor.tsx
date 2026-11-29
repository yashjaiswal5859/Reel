import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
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
  onTranscriptChange?: (updated: StoredTranscript) => void
  scenes: SceneCard[]
  onConfirmed: () => void
  onRefineScene: (sceneID: string, refinePrompt: string) => Promise<void>
  onReRender: (selections?: ManualTimelineSelection[]) => Promise<void>
  busyScene: string | null
  rerendering: boolean
}

const MODE_COLORS: Record<string, string> = {
  presenter_only: '#334155',
  split_screen: '#2563eb',
  full_animation: '#2563eb',
  picture_in_picture: '#2563eb',
}

export function TimelineEditor({
  jobID,
  stage,
  inputKey,
  localVideoUrl,
  durationSec,
  transcript,
  onTranscriptChange,
  scenes,
  onConfirmed,
  onRefineScene,
  onReRender,
  busyScene,
  rerendering,
}: TimelineEditorProps) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const timelineRef = useRef<HTMLDivElement>(null)
  const justDraggedRef = useRef(false)

  const [currentTime, setCurrentTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [videoDur, setVideoDur] = useState(durationSec || 0)
  const [zoom, setZoom] = useState(1)
  const [filmstrip, setFilmstrip] = useState<string[]>([])
  const [previewMode, setPreviewMode] = useState<'raw' | 'final'>('raw')

  // Playhead drag state
  const [draggingPlayhead, setDraggingPlayhead] = useState(false)

  // Subtitle editing & sliding state
  const [selectedSubIdx, setSelectedSubIdx] = useState<number | null>(null)
  const [savingSub, setSavingSub] = useState(false)
  const [subDragState, setSubDragState] = useState<{
    idx: number
    kind: 'move' | 'trim-left' | 'trim-right'
    startX: number
    origStart: number
    origEnd: number
  } | null>(null)

  // 2-click AI range selection + Manual cutaway selections (starts empty!) + Undo/Redo
  const [pendingStart, setPendingStart] = useState<number | null>(null)
  const [hoverTime, setHoverTime] = useState<number | null>(null)
  const [selections, setSelections] = useState<ManualTimelineSelection[]>([])
  const [undoStack, setUndoStack] = useState<ManualTimelineSelection[][]>([])
  const [redoStack, setRedoStack] = useState<ManualTimelineSelection[][]>([])
  const [selectedSelIdx, setSelectedSelIdx] = useState<number | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [renderVersion, setRenderVersion] = useState(0)
  const [localError, setLocalError] = useState('')

  // Post-generation scene refinement
  const [refineText, setRefineText] = useState('')
  const syncedScenesSigRef = useRef<string>('')

  // Sync generated animated scenes into editable selections whenever scenes update from backend
  useEffect(() => {
    if (scenes.length === 0) return
    const sig = scenes.map((s) => `${s.scene_id}:${s.start_sec}:${s.end_sec}:${s.display_mode}:${s.regen_count ?? 0}`).join('|')
    if (syncedScenesSigRef.current === sig) return
    syncedScenesSigRef.current = sig

    const animated: ManualTimelineSelection[] = scenes
      .filter((sc) => sc.display_mode !== 'presenter_only')
      .map((sc) => ({
        id: sc.scene_id,
        start_sec: Number(sc.start_sec.toFixed(2)),
        end_sec: Number(sc.end_sec.toFixed(2)),
        display_mode: (sc.display_mode as ManualTimelineSelection['display_mode']) || 'split_screen',
        prompt: sc.prompt || '',
      }))
    setSelections(animated)
  }, [scenes])

  // Cutaway Drag / Trim state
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

  const isRendering =
    confirming ||
    rerendering ||
    ['generating_storyboard', 'generating_images', 'images_ready', 'animating', 'composing'].includes(stage)

  const finalVideoSrc = useMemo(
    () => (jobID ? `${api.downloadUrl(jobID)}?v=${renderVersion}#t=0.01` : ''),
    [jobID, renderVersion],
  )
  const activeVideoSrc = previewMode === 'final' && stage === 'completed' ? finalVideoSrc : rawVideoSrc

  useEffect(() => {
    if (stage === 'completed' && !rerendering) {
      setRenderVersion((v) => v + 1)
      setPreviewMode('final')
    } else if (stage !== 'completed') {
      setPreviewMode('raw')
    }
  }, [stage, rerendering])

  useEffect(() => {
    if (isRendering && videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause()
    }
  }, [isRendering])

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

  const timeFromClientX = (clientX: number) => {
    if (!timelineRef.current) return 0
    const rect = timelineRef.current.getBoundingClientRect()
    const pct = Math.max(0, Math.min(1, (clientX - rect.left) / (rect.width || 1)))
    return Number((pct * effectiveDur).toFixed(2))
  }

  // Drag-and-drop playhead scrubbing
  useEffect(() => {
    if (!draggingPlayhead) return
    const onMove = (e: MouseEvent) => {
      seekTo(timeFromClientX(e.clientX))
    }
    const onUp = () => setDraggingPlayhead(false)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [draggingPlayhead, effectiveDur])

  // Slide / trim subtitle segments on Track 2
  useEffect(() => {
    if (!subDragState || !transcript || !onTranscriptChange) return
    const onMove = (e: MouseEvent) => {
      if (!timelineRef.current) return
      justDraggedRef.current = true
      const width = timelineRef.current.clientWidth || 1
      const deltaSec = ((e.clientX - subDragState.startX) / width) * effectiveDur
      const dur = subDragState.origEnd - subDragState.origStart

      const nextSegs = transcript.transcript.segments.map((seg, i) => {
        if (i !== subDragState.idx) return seg
        if (subDragState.kind === 'move') {
          const ns = Math.max(0, Math.min(effectiveDur - dur, subDragState.origStart + deltaSec))
          return { ...seg, start: Number(ns.toFixed(2)), end: Number((ns + dur).toFixed(2)), words: undefined }
        }
        if (subDragState.kind === 'trim-left') {
          const ns = Math.max(0, Math.min(seg.end - 0.25, subDragState.origStart + deltaSec))
          return { ...seg, start: Number(ns.toFixed(2)), words: undefined }
        }
        const ne = Math.min(effectiveDur, Math.max(seg.start + 0.25, subDragState.origEnd + deltaSec))
        return { ...seg, end: Number(ne.toFixed(2)), words: undefined }
      })
      onTranscriptChange({
        ...transcript,
        transcript: { ...transcript.transcript, segments: nextSegs },
      })
    }
    const onUp = () => setSubDragState(null)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [subDragState, transcript, onTranscriptChange, effectiveDur])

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
    const s = Number(Math.max(0, Math.min(start, end)).toFixed(2))
    const e = Number(Math.min(effectiveDur, Math.max(s + 0.5, Math.max(start, end))).toFixed(2))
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

  // Clamp a [start, target] range against existing clips so two AI clips never overlap.
  const clampRangeNoOverlap = (start: number, target: number, clips: ManualTimelineSelection[]): [number, number] => {
    if (target >= start) {
      let end = target
      for (const c of clips) {
        if (c.start_sec >= start - 0.05 && c.start_sec < end) {
          end = Math.min(end, c.start_sec)
        }
      }
      return [start, Math.max(start, end)]
    }
    let s = target
    for (const c of clips) {
      if (c.end_sec <= start + 0.05 && c.end_sec > s) {
        s = Math.max(s, c.end_sec)
      }
    }
    return [Math.min(s, start), start]
  }

  // 2-click handler on Track 3 empty space: 1st click sets start, 2nd click sets end & opens prompt box
  // Allows adding multiple non-overlapping blue clips across the rest of the timeline.
  const handleTrack3Click = (e: React.MouseEvent<HTMLDivElement>) => {
    if (justDraggedRef.current) {
      justDraggedRef.current = false
      return
    }
    const t = timeFromClientX(e.clientX)
    seekTo(t)

    if (pendingStart === null) {
      const insideExisting = selections.some((c) => t >= c.start_sec && t <= c.end_sec)
      if (insideExisting) return
      setPendingStart(t)
      setHoverTime(t)
      setSelectedSelIdx(null)
    } else {
      let [s, end] = clampRangeNoOverlap(pendingStart, t, selections)
      if (end - s < 0.4 && Math.abs(t - pendingStart) < 0.2) {
        [, end] = clampRangeNoOverlap(pendingStart, Math.min(effectiveDur, pendingStart + 2.0), selections)
      }
      if (end - s >= 0.4) {
        addSelectionAt(s, end, '')
      }
      setPendingStart(null)
      setHoverTime(null)
    }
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

  // Handle mouse drag for cutaway move & trim
  useEffect(() => {
    if (!dragState) return
    const onMove = (e: MouseEvent) => {
      if (!timelineRef.current) return
      justDraggedRef.current = true
      const width = timelineRef.current.clientWidth || 1
      const deltaSec = ((e.clientX - dragState.startX) / width) * effectiveDur
      const dur = dragState.origEnd - dragState.origStart

      setSelections((prev) => {
        const others = prev.filter((_, i) => i !== dragState.idx)
        return prev.map((item, i) => {
          if (i !== dragState.idx) return item
          // Neighbor bounds so dragged/trimmed clips never overlap other AI clips
          let minBound = 0
          let maxBound = effectiveDur
          for (const o of others) {
            if (o.end_sec <= dragState.origStart + 0.05 && o.end_sec > minBound) minBound = o.end_sec
            if (o.start_sec >= dragState.origEnd - 0.05 && o.start_sec < maxBound) maxBound = o.start_sec
          }
          if (dragState.kind === 'move') {
            const ns = Math.max(minBound, Math.min(maxBound - dur, dragState.origStart + deltaSec))
            return { ...item, start_sec: Number(ns.toFixed(2)), end_sec: Number((ns + dur).toFixed(2)) }
          }
          if (dragState.kind === 'trim-left') {
            const ns = Math.max(minBound, Math.min(item.end_sec - 0.4, dragState.origStart + deltaSec))
            return { ...item, start_sec: Number(ns.toFixed(2)) }
          }
          const ne = Math.min(maxBound, Math.max(item.start_sec + 0.4, dragState.origEnd + deltaSec))
          return { ...item, end_sec: Number(ne.toFixed(2)) }
        })
      })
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
    seekTo(timeFromClientX(e.clientX))
  }

  const handleSaveSubtitles = async () => {
    if (!transcript || !jobID) return
    setSavingSub(true)
    setLocalError('')
    try {
      const updated = await api.updateTranscript(jobID, transcript.transcript)
      onTranscriptChange?.(updated)
    } catch (e) {
      setLocalError((e as Error).message)
    } finally {
      setSavingSub(false)
    }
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
    const segs = transcript?.transcript.segments
    if (!segs || segs.length === 0) return ''
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i]
      const nextStart = i < segs.length - 1 ? segs[i + 1].start : s.end + 0.7
      const holdEnd = nextStart - s.end <= 1.5 ? nextStart : s.end
      if (currentTime >= s.start && currentTime <= holdEnd) {
        return s.text
      }
    }
    return ''
  }, [transcript, currentTime])

  // Live composited cutaway state at currentTime (reflects both generated scene images and live cutaway edits!)
  const activeCutaway = useMemo(() => {
    if (previewMode === 'final' && stage === 'completed') return null
    const sel = selections.find((s) => currentTime >= s.start_sec && currentTime < s.end_sec)
    if (!sel) return null
    const matchedScene = scenes.find(
      (sc) => sc.scene_id === sel.id || (Math.abs(sc.start_sec - sel.start_sec) < 0.25 && sc.display_mode !== 'presenter_only'),
    )
    return {
      mode: sel.display_mode,
      previewUrl: matchedScene?.preview_url ? `${matchedScene.preview_url}?v=${matchedScene.regen_count ?? 0}` : '',
      prompt: sel.prompt || 'AI Animation Cutaway',
    }
  }, [previewMode, stage, scenes, selections, currentTime])

  const hasSubtitles = Boolean(transcript && transcript.transcript.segments.length > 0)
  const isAwaitingConfirm = stage === 'awaiting_timeline'
  const playheadPct = (currentTime / effectiveDur) * 100
  const selectedSub = selectedSubIdx !== null && transcript?.transcript.segments[selectedSubIdx] ? transcript.transcript.segments[selectedSubIdx] : null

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
        {/* Live Composited Video Preview (reflects subtitle edits + AI cutaways in real time!) */}
        <div className="nle-viewport">
          {isRendering && (
            <div className="nle-render-buffer">
              <Loader2 size={30} className="spin" color="#818cf8" />
              <div style={{ fontWeight: 700, fontSize: 15 }}>
                Please wait for result video...
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                {rerendering ? 'Re-rendering with your updated cutaways...' : `Stage: ${stage.replace(/_/g, ' ')}`}
              </div>
            </div>
          )}

          {activeCutaway && !isRendering && (
            <div className={`nle-anim-layer ${activeCutaway.mode}`}>
              {activeCutaway.previewUrl ? (
                <img src={activeCutaway.previewUrl} alt={activeCutaway.prompt} />
              ) : (
                <div style={{ padding: 14, textAlign: 'center' }}>
                  <Sparkles size={22} style={{ marginBottom: 6 }} />
                  <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 4 }}>
                    AI Cutaway ({activeCutaway.mode.replace(/_/g, ' ')})
                  </div>
                  <div style={{ fontSize: 11, opacity: 0.9 }}>
                    {activeCutaway.prompt}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className={`nle-video-layer ${activeCutaway ? activeCutaway.mode : 'presenter_only'}`}>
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
          </div>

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
            <button className="btn" disabled={selectedSelIdx === null} onClick={splitSelectedAtPlayhead} title="Split at playhead">
              <Scissors size={14} /> Split
            </button>
            <button className="btn" onClick={() => addSelectionAt(currentTime, currentTime + 3)}>
              <Plus size={14} /> Add Cutaway (3s)
            </button>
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

              {/* Track 2: Subtitles (Slide, Trim, Click to Edit) */}
              <div className="nle-track-label">
                <span>Track 2 · Subtitles (slide or click to edit text)</span>
                <span>{hasSubtitles ? `${transcript?.transcript.segments.length} segments` : 'Generating...'}</span>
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
                        className={`nle-clip ${selectedSubIdx === i ? 'selected' : ''}`}
                        title={`${seg.start.toFixed(1)}s–${seg.end.toFixed(1)}s: ${seg.text}`}
                        style={{
                          left: `${left}%`,
                          width: `${width}%`,
                          background: '#1e293b',
                          border: '1px solid #475569',
                        }}
                        onClick={(e) => {
                          e.stopPropagation()
                          setSelectedSubIdx(i)
                          setSelectedSelIdx(null)
                          seekTo(seg.start)
                        }}
                        onMouseDown={(e) => {
                          e.stopPropagation()
                          setSelectedSubIdx(i)
                          setSubDragState({
                            idx: i,
                            kind: 'move',
                            startX: e.clientX,
                            origStart: seg.start,
                            origEnd: seg.end,
                          })
                        }}
                      >
                        <div
                          className="nle-trim-handle left"
                          onMouseDown={(e) => {
                            e.stopPropagation()
                            setSelectedSubIdx(i)
                            setSubDragState({
                              idx: i,
                              kind: 'trim-left',
                              startX: e.clientX,
                              origStart: seg.start,
                              origEnd: seg.end,
                            })
                          }}
                        />
                        <span style={{ padding: '0 4px', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {seg.text}
                        </span>
                        <div
                          className="nle-trim-handle right"
                          onMouseDown={(e) => {
                            e.stopPropagation()
                            setSelectedSubIdx(i)
                            setSubDragState({
                              idx: i,
                              kind: 'trim-right',
                              startX: e.clientX,
                              origStart: seg.start,
                              origEnd: seg.end,
                            })
                          }}
                        />
                      </div>
                    )
                  })
                )}
              </div>

              {/* Track 3: AI Animation Cutaways (2-click start -> end, always editable!) */}
              <div className="nle-track-label">
                <span>Track 3 · AI Animation Cutaways</span>
                <span style={{ color: pendingStart !== null ? '#c084fc' : undefined }}>
                  {pendingStart !== null
                    ? `Start set at ${pendingStart.toFixed(1)}s — click Track 3 again for End time`
                    : selections.length === 0
                      ? 'Click start & click end on track to add animation'
                      : `${selections.length} blue cutaway${selections.length === 1 ? '' : 's'} (click empty space to add more)`}
                </span>
              </div>
              <div
                className="nle-track"
                onClick={handleTrack3Click}
                onMouseMove={(e) => {
                  if (pendingStart !== null) {
                    setHoverTime(timeFromClientX(e.clientX))
                  }
                }}
                onMouseLeave={() => {
                  if (pendingStart !== null) setHoverTime(null)
                }}
              >
                {pendingStart !== null && (
                  <div className="nle-pending-marker" style={{ left: `${(pendingStart / effectiveDur) * 100}%` }} />
                )}
                {pendingStart !== null && hoverTime !== null && (() => {
                  const [ps, pe] = clampRangeNoOverlap(pendingStart, hoverTime, selections)
                  const left = (ps / effectiveDur) * 100
                  const width = Math.max(0.5, ((pe - ps) / effectiveDur) * 100)
                  return (
                    <div
                      style={{
                        position: 'absolute',
                        left: `${left}%`,
                        width: `${width}%`,
                        top: 3,
                        bottom: 3,
                        background: 'rgba(245, 158, 11, 0.38)',
                        border: '2px dashed #fbbf24',
                        borderRadius: 6,
                        pointerEvents: 'none',
                        zIndex: 5,
                      }}
                    />
                  )
                })()}
                {selections.map((sel, idx) => {
                  const left = (sel.start_sec / effectiveDur) * 100
                  const width = Math.max(2.5, ((sel.end_sec - sel.start_sec) / effectiveDur) * 100)
                  return (
                    <div
                      key={sel.id || idx}
                      className={`nle-clip ${selectedSelIdx === idx ? 'selected' : ''}`}
                      style={{
                        left: `${left}%`,
                        width: `${width}%`,
                        background: MODE_COLORS[sel.display_mode] || '#2563eb',
                      }}
                      onClick={(e) => {
                        e.stopPropagation()
                        setSelectedSelIdx(idx)
                        setSelectedSubIdx(null)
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
                })}
              </div>

              {/* Global Draggable Playhead Cursor */}
              <div
                className="nle-playhead"
                style={{ left: `${playheadPct}%` }}
                title="Drag playhead to scrub"
                onMouseDown={(e) => {
                  e.stopPropagation()
                  setDraggingPlayhead(true)
                }}
              />
            </div>
          </div>

          {/* Inline Subtitle Editor when a Subtitle block is clicked/slid */}
          {selectedSub && selectedSubIdx !== null && transcript && (
            <div style={{ background: 'var(--surface-2)', padding: 10, borderRadius: 10, border: '1px solid var(--border)', display: 'grid', gap: 8 }}>
              <div className="row">
                <strong style={{ fontSize: 13 }}>
                  Edit Subtitle #{selectedSubIdx + 1} ({selectedSub.start.toFixed(2)}s – {selectedSub.end.toFixed(2)}s)
                </strong>
                <button className="btn btn-primary" disabled={savingSub} onClick={handleSaveSubtitles}>
                  <Check size={14} /> {savingSub ? 'Saving...' : 'Save Subtitles'}
                </button>
              </div>
              <input
                className="input"
                value={selectedSub.text}
                onChange={(e) => {
                  const val = e.target.value
                  const nextSegs = transcript.transcript.segments.map((s, idx) =>
                    idx === selectedSubIdx ? { ...s, text: val, words: undefined } : s,
                  )
                  onTranscriptChange?.({
                    ...transcript,
                    transcript: { ...transcript.transcript, segments: nextSegs },
                  })
                }}
              />
            </div>
          )}

          {/* Unified Cutaway Inspector & Generate / Re-render CTA */}
          <div style={{ background: 'var(--surface-2)', padding: 12, borderRadius: 10, border: '1px solid var(--border)', display: 'grid', gap: 10 }}>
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

                <input
                  className="input"
                  autoFocus
                  placeholder="Optional prompt for AI animation in this range (e.g. 'monkey Prince Dubey wearing sunglasses')..."
                  value={selections[selectedSelIdx].prompt}
                  onChange={(e) => updateSelection(selectedSelIdx, { prompt: e.target.value })}
                />

                {scenes.some((sc) => sc.scene_id === selections[selectedSelIdx].id) && (
                  <div className="row" style={{ gap: 8 }}>
                    <input
                      className="input"
                      style={{ flex: 1 }}
                      placeholder="Follow-up prompt to refine this generated image..."
                      value={refineText}
                      onChange={(e) => setRefineText(e.target.value)}
                    />
                    <button
                      className="btn"
                      disabled={busyScene === selections[selectedSelIdx].id || !refineText.trim()}
                      onClick={async () => {
                        await onRefineScene(selections[selectedSelIdx].id!, refineText.trim())
                        setRefineText('')
                      }}
                    >
                      <Wand2 size={14} /> {busyScene === selections[selectedSelIdx].id ? 'Updating...' : 'Apply & Regenerate'}
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <span className="muted">
                {pendingStart !== null
                  ? `Start marked at ${pendingStart.toFixed(1)}s — click Track 3 again to set End time.`
                  : '1st click on Track 3 = Start, 2nd click = End + Prompt. Add multiple blue clips anywhere.'}
              </span>
              {scenes.length === 0 ? (
                <button
                  className="btn btn-primary"
                  disabled={!isAwaitingConfirm || confirming}
                  onClick={handleConfirmTimeline}
                >
                  <Sparkles size={14} />
                  {confirming
                    ? 'Generating...'
                    : `Generate ${selections.length} Clip${selections.length === 1 ? '' : 's'} & Render`}
                </button>
              ) : (
                <button
                  className="btn btn-primary"
                  disabled={rerendering}
                  onClick={() => onReRender(selections)}
                >
                  <RefreshCw size={14} /> {rerendering ? 'Re-rendering...' : `Apply ${selections.length} Cutaway${selections.length === 1 ? '' : 's'} & Re-render`}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
