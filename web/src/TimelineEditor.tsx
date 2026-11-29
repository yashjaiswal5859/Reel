import { useEffect, useMemo, useRef, useState } from 'react'
import { Film, Pause, Play, Plus, RefreshCw, Sparkles, Trash2, Wand2 } from 'lucide-react'
import { api, ManualTimelineSelection, SceneCard, StoredTranscript } from './api'

interface TimelineEditorProps {
  jobID: string
  stage: string
  inputKey?: string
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
  split_screen: '#6366f1',
  full_animation: '#a855f7',
  picture_in_picture: '#0d9488',
}

export function TimelineEditor({
  jobID,
  stage,
  inputKey,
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
  const [currentTime, setCurrentTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [videoDur, setVideoDur] = useState(durationSec || 20)

  // Manual timeline selection state
  const [selections, setSelections] = useState<ManualTimelineSelection[]>([])
  const [selectedSelIdx, setSelectedSelIdx] = useState<number | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [localError, setLocalError] = useState('')

  // Post-generation scene refinement state
  const [selectedSceneID, setSelectedSceneID] = useState<string | null>(null)
  const [refineText, setRefineText] = useState('')

  useEffect(() => {
    if (durationSec > 0) setVideoDur(durationSec)
  }, [durationSec])

  useEffect(() => {
    if (scenes.length > 0 && !selectedSceneID) {
      setSelectedSceneID(scenes[0].scene_id)
    }
  }, [scenes, selectedSceneID])

  const effectiveDur = useMemo(() => {
    const tDur = transcript?.transcript.duration || 0
    return Math.max(videoDur, tDur, 1)
  }, [videoDur, transcript])

  const videoSrc = useMemo(() => {
    if (!jobID) return ''
    if (stage === 'completed') {
      return `${api.downloadUrl(jobID)}#t=0.01`
    }
    const filename = inputKey ? inputKey.split('/').pop() || 'input.mp4' : 'input.mp4'
    return `/api/v1/jobs/${encodeURIComponent(jobID)}/assets/${encodeURIComponent(filename)}`
  }, [jobID, stage, inputKey])

  const seekTo = (sec: number) => {
    const clamped = Math.max(0, Math.min(effectiveDur, sec))
    setCurrentTime(clamped)
    if (videoRef.current) {
      videoRef.current.currentTime = clamped
    }
  }

  const togglePlay = () => {
    if (!videoRef.current) return
    if (videoRef.current.paused) {
      videoRef.current.play()
      setPlaying(true)
    } else {
      videoRef.current.pause()
      setPlaying(false)
    }
  }

  const addSelectionAt = (start: number, end: number, defaultPrompt = '') => {
    const s = Number(Math.max(0, start).toFixed(2))
    const e = Number(Math.min(effectiveDur, Math.max(s + 0.5, end)).toFixed(2))
    const next: ManualTimelineSelection = {
      id: `sel-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      start_sec: s,
      end_sec: e,
      display_mode: 'split_screen',
      prompt: defaultPrompt,
    }
    setSelections((prev) => {
      const updated = [...prev, next].sort((a, b) => a.start_sec - b.start_sec)
      setSelectedSelIdx(updated.findIndex((x) => x.id === next.id))
      return updated
    })
  }

  const updateSelection = (idx: number, patch: Partial<ManualTimelineSelection>) => {
    setSelections((prev) => prev.map((item, i) => (i === idx ? { ...item, ...patch } : item)))
  }

  const removeSelection = (idx: number) => {
    setSelections((prev) => prev.filter((_, i) => i !== idx))
    setSelectedSelIdx(null)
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

  const handleTimelineClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    seekTo(pct * effectiveDur)
  }

  const activeScene = scenes.find((s) => s.scene_id === selectedSceneID) || null
  const isManualWait = stage === 'awaiting_timeline'

  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="row" style={{ marginBottom: 12 }}>
        <h2 className="card-title" style={{ margin: 0 }}>
          <Film size={18} /> {isManualWait ? 'Select Timeline Ranges for AI Animation' : 'Studio Timeline & Prompt Refinement'}
        </h2>
        <div className="row" style={{ gap: 8 }}>
          <span className="muted" style={{ fontVariantNumeric: 'tabular-nums' }}>
            {currentTime.toFixed(1)}s / {effectiveDur.toFixed(1)}s
          </span>
          <button className="btn" onClick={togglePlay}>
            {playing ? <Pause size={14} /> : <Play size={14} />}
            {playing ? 'Pause' : 'Play'}
          </button>
        </div>
      </div>

      {localError && <div className="error-banner">{localError}</div>}

      <div style={{ display: 'grid', gridTemplateColumns: '260px 1fr', gap: 16, alignItems: 'start' }}>
        {/* Video Preview */}
        <div style={{ background: '#000', borderRadius: 10, overflow: 'hidden', border: '1px solid var(--border)' }}>
          <video
            ref={videoRef}
            src={videoSrc}
            controls
            onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
            onLoadedMetadata={(e) => {
              if (e.currentTarget.duration && isFinite(e.currentTarget.duration)) {
                setVideoDur(e.currentTarget.duration)
              }
            }}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            style={{ width: '100%', maxHeight: 340, display: 'block' }}
          />
        </div>

        {/* Filmora-Style Multi-Track Timeline */}
        <div style={{ display: 'grid', gap: 10 }}>
          {/* Time Ruler */}
          <div
            onClick={handleTimelineClick}
            title="Click anywhere to seek"
            style={{
              position: 'relative',
              height: 24,
              background: 'var(--surface-2)',
              borderRadius: 6,
              border: '1px solid var(--border)',
              cursor: 'pointer',
              overflow: 'hidden',
            }}
          >
            {[0, 0.25, 0.5, 0.75, 1].map((p) => (
              <span
                key={p}
                className="muted"
                style={{
                  position: 'absolute',
                  left: `${p * 100}%`,
                  top: 3,
                  transform: p === 1 ? 'translateX(-100%)' : p === 0 ? 'none' : 'translateX(-50%)',
                  fontSize: 11,
                  padding: '0 4px',
                }}
              >
                {(p * effectiveDur).toFixed(1)}s
              </span>
            ))}
            <div
              style={{
                position: 'absolute',
                left: `${(currentTime / effectiveDur) * 100}%`,
                top: 0,
                bottom: 0,
                width: 2,
                background: '#ef4444',
                pointerEvents: 'none',
              }}
            />
          </div>

          {/* Track 1: Transcript / Raw Video */}
          <div>
            <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
              Track 1: Raw Video + Subtitles (click segment to seek{isManualWait ? ' or animate' : ''})
            </div>
            <div
              style={{
                position: 'relative',
                height: 36,
                background: '#1e293b',
                borderRadius: 6,
                border: '1px solid var(--border)',
                overflow: 'hidden',
              }}
            >
              {transcript?.transcript.segments.map((seg, i) => {
                const left = (seg.start / effectiveDur) * 100
                const width = Math.max(2, ((seg.end - seg.start) / effectiveDur) * 100)
                return (
                  <div
                    key={i}
                    onClick={() => seekTo(seg.start)}
                    title={`${seg.start.toFixed(1)}s-${seg.end.toFixed(1)}s: ${seg.text}`}
                    style={{
                      position: 'absolute',
                      left: `${left}%`,
                      width: `${width}%`,
                      top: 3,
                      bottom: 3,
                      background: '#334155',
                      border: '1px solid #475569',
                      borderRadius: 4,
                      padding: '2px 6px',
                      fontSize: 11,
                      overflow: 'hidden',
                      whiteSpace: 'nowrap',
                      textOverflow: 'ellipsis',
                      cursor: 'pointer',
                    }}
                  >
                    {seg.text}
                  </div>
                )
              })}
              <div
                style={{
                  position: 'absolute',
                  left: `${(currentTime / effectiveDur) * 100}%`,
                  top: 0,
                  bottom: 0,
                  width: 2,
                  background: '#ef4444',
                  pointerEvents: 'none',
                }}
              />
            </div>
          </div>

          {/* Track 2: AI Animation Cutaways */}
          <div>
            <div className="row" style={{ marginBottom: 4 }}>
              <span className="muted" style={{ fontSize: 11 }}>
                Track 2: AI Animation Cutaways (unselected = Raw Video)
              </span>
              {isManualWait && (
                <button
                  className="btn"
                  style={{ padding: '4px 10px', fontSize: 12 }}
                  onClick={() => addSelectionAt(currentTime, currentTime + 3)}
                >
                  <Plus size={13} /> Add Animation at Playhead (3s)
                </button>
              )}
            </div>

            <div
              onClick={!isManualWait ? handleTimelineClick : undefined}
              style={{
                position: 'relative',
                height: 44,
                background: '#0f172a',
                borderRadius: 6,
                border: '1px solid var(--border)',
                overflow: 'hidden',
              }}
            >
              {isManualWait
                ? selections.map((sel, idx) => {
                    const left = (sel.start_sec / effectiveDur) * 100
                    const width = Math.max(3, ((sel.end_sec - sel.start_sec) / effectiveDur) * 100)
                    const active = selectedSelIdx === idx
                    return (
                      <div
                        key={sel.id || idx}
                        onClick={(e) => {
                          e.stopPropagation()
                          setSelectedSelIdx(idx)
                          seekTo(sel.start_sec)
                        }}
                        style={{
                          position: 'absolute',
                          left: `${left}%`,
                          width: `${width}%`,
                          top: 4,
                          bottom: 4,
                          background: MODE_COLORS[sel.display_mode] || '#6366f1',
                          border: active ? '2px solid #fff' : '1px solid rgba(255,255,255,0.25)',
                          borderRadius: 6,
                          padding: '4px 8px',
                          fontSize: 11,
                          fontWeight: 600,
                          cursor: 'pointer',
                          overflow: 'hidden',
                          whiteSpace: 'nowrap',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {sel.prompt || sel.display_mode}
                      </div>
                    )
                  })
                : scenes.map((sc) => {
                    const left = (sc.start_sec / effectiveDur) * 100
                    const width = Math.max(2, ((sc.end_sec - sc.start_sec) / effectiveDur) * 100)
                    const mode = sc.display_mode || 'split_screen'
                    const active = selectedSceneID === sc.scene_id
                    return (
                      <div
                        key={sc.scene_id}
                        onClick={(e) => {
                          e.stopPropagation()
                          setSelectedSceneID(sc.scene_id)
                          seekTo(sc.start_sec)
                        }}
                        title={`Scene #${sc.index} (${mode}): ${sc.description}`}
                        style={{
                          position: 'absolute',
                          left: `${left}%`,
                          width: `${width}%`,
                          top: 4,
                          bottom: 4,
                          background: MODE_COLORS[mode] || '#6366f1',
                          border: active ? '2px solid #fff' : '1px solid rgba(255,255,255,0.2)',
                          borderRadius: 6,
                          padding: '4px 6px',
                          fontSize: 11,
                          cursor: 'pointer',
                          overflow: 'hidden',
                          whiteSpace: 'nowrap',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        #{sc.index} {mode === 'presenter_only' ? 'Raw' : mode}
                      </div>
                    )
                  })}

              <div
                style={{
                  position: 'absolute',
                  left: `${(currentTime / effectiveDur) * 100}%`,
                  top: 0,
                  bottom: 0,
                  width: 2,
                  background: '#ef4444',
                  pointerEvents: 'none',
                }}
              />
            </div>
          </div>

          {/* Manual Mode Inspector & Confirm */}
          {isManualWait && (
            <div style={{ background: 'var(--surface-2)', padding: 12, borderRadius: 10, border: '1px solid var(--border)', display: 'grid', gap: 10 }}>
              {transcript?.transcript.segments && transcript.transcript.segments.length > 0 && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <span className="muted" style={{ fontSize: 12, alignSelf: 'center' }}>Quick-add from transcript:</span>
                  {transcript.transcript.segments.map((seg, i) => (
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

              {selectedSelIdx !== null && selections[selectedSelIdx] ? (
                <div style={{ display: 'grid', gap: 8 }}>
                  <div style={{ display: 'grid', gridTemplateColumns: '100px 100px 1fr auto', gap: 8, alignItems: 'center' }}>
                    <label className="muted" style={{ fontSize: 12 }}>
                      Start (s)
                      <input
                        className="input"
                        type="number"
                        step="0.5"
                        min={0}
                        max={effectiveDur}
                        value={selections[selectedSelIdx].start_sec}
                        onChange={(e) => updateSelection(selectedSelIdx, { start_sec: Number(e.target.value) })}
                      />
                    </label>
                    <label className="muted" style={{ fontSize: 12 }}>
                      End (s)
                      <input
                        className="input"
                        type="number"
                        step="0.5"
                        min={0.5}
                        max={effectiveDur}
                        value={selections[selectedSelIdx].end_sec}
                        onChange={(e) => updateSelection(selectedSelIdx, { end_sec: Number(e.target.value) })}
                      />
                    </label>
                    <label className="muted" style={{ fontSize: 12 }}>
                      Display Mode
                      <select
                        className="select"
                        style={{ width: '100%' }}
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
                    <button
                      className="btn btn-danger"
                      style={{ marginTop: 16 }}
                      onClick={() => removeSelection(selectedSelIdx)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>

                  <textarea
                    className="textarea"
                    rows={2}
                    placeholder="Describe what AI should animate in this range (e.g., 'The monkey Prince Dubey wearing sunglasses jumping on a tree')..."
                    value={selections[selectedSelIdx].prompt}
                    onChange={(e) => updateSelection(selectedSelIdx, { prompt: e.target.value })}
                  />
                </div>
              ) : (
                <div className="muted" style={{ fontSize: 12 }}>
                  Click "+ Add Animation at Playhead (3s)" or a transcript segment above to mark where AI animations should appear. Everything else stays raw video + subtitles.
                </div>
              )}

              <div className="row" style={{ justifyContent: 'flex-end' }}>
                <button className="btn btn-primary" disabled={confirming} onClick={handleConfirmTimeline}>
                  <Sparkles size={14} /> {confirming ? 'Starting Generation...' : `Generate ${selections.length} Animated Clip${selections.length === 1 ? '' : 's'} & Render Video`}
                </button>
              </div>
            </div>
          )}

          {/* Post-Generation Prompt Refinement & Re-render */}
          {!isManualWait && activeScene && (
            <div style={{ background: 'var(--surface-2)', padding: 12, borderRadius: 10, border: '1px solid var(--border)', display: 'grid', gap: 8 }}>
              <div className="row">
                <strong style={{ fontSize: 13 }}>
                  Selected: Scene #{activeScene.index} ({activeScene.start_sec.toFixed(1)}s–{activeScene.end_sec.toFixed(1)}s · {activeScene.display_mode || 'split_screen'})
                </strong>
                <button
                  className="btn btn-primary"
                  disabled={rerendering}
                  onClick={onReRender}
                >
                  <RefreshCw size={14} /> {rerendering ? 'Re-rendering...' : 'Re-render Final Video'}
                </button>
              </div>

              {activeScene.display_mode !== 'presenter_only' && (
                <div className="row" style={{ gap: 8 }}>
                  <input
                    className="input"
                    style={{ flex: 1 }}
                    placeholder="Follow-up prompt for this clip (e.g., 'make the monkey wear sunglasses' or 'sunset lighting')..."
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
                    <Wand2 size={14} /> {busyScene === activeScene.scene_id ? 'Updating...' : 'Apply Prompt & Regenerate'}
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
