import { useEffect, useMemo, useRef, useState } from 'react'
import {
  EditorProvider,
  Preview,
  Timeline,
  TimelineRef,
  useTimelineEngine,
  usePlaybackStore,
  useSelectionStore,
  useTracksStore,
  secondsToFrames,
  framesToSeconds,
} from '@elah/editor'
import {
  Film,
  Maximize2,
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

const FPS = 30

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

interface ClipMeta {
  display_mode: 'split_screen' | 'full_animation' | 'picture_in_picture'
  prompt: string
  scene_id?: string
}

export function TimelineEditor(props: TimelineEditorProps) {
  if (!props.jobID) return null
  return (
    <EditorProvider fps={FPS} stage={{ width: 1080, height: 1920 }}>
      <TimelineStudioInner {...props} />
    </EditorProvider>
  )
}

function TimelineStudioInner({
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
  const engine = useTimelineEngine()
  const timelineRef = useRef<TimelineRef>(null)

  const currentFrame = usePlaybackStore((s) => s.currentFrame)
  const isPlaying = usePlaybackStore((s) => s.isPlaying)
  const zoom = usePlaybackStore((s) => s.zoom)
  const togglePlayPause = usePlaybackStore((s) => s.togglePlayPause)
  const selectedClipIds = useSelectionStore((s) => s.selectedClipIds)
  const tracks = useTracksStore((s) => s.tracks)

  const [rawTrackId, setRawTrackId] = useState<string>('')
  const [animTrackId, setAnimTrackId] = useState<string>('')
  const [subTrackId, setSubTrackId] = useState<string>('')
  const [clipMeta, setClipMeta] = useState<Record<string, ClipMeta>>({})
  const [confirming, setConfirming] = useState(false)
  const [localError, setLocalError] = useState('')
  const [refineText, setRefineText] = useState('')
  const [previewMode, setPreviewMode] = useState<'elah' | 'final'>('elah')

  const loadedJobRef = useRef<string>('')
  const loadedTranscriptRef = useRef<string>('')
  const loadedScenesSigRef = useRef<string>('')

  const effectiveDur = useMemo(() => {
    const tDur = transcript?.transcript.duration || 0
    return Math.max(durationSec, tDur, 1)
  }, [durationSec, transcript])

  const rawVideoUrl = useMemo(() => {
    const filename = inputKey ? inputKey.split('/').pop() || 'input.mp4' : 'input.mp4'
    return `/api/v1/jobs/${encodeURIComponent(jobID)}/assets/${encodeURIComponent(filename)}`
  }, [jobID, inputKey])

  const finalVideoUrl = useMemo(() => `${api.downloadUrl(jobID)}#t=0.01`, [jobID])

  useEffect(() => {
    if (stage === 'completed') {
      setPreviewMode('final')
    } else {
      setPreviewMode('elah')
    }
  }, [stage])

  // Initialize Elah tracks & load raw presenter video once per job (AI Animation Cutaways starts empty)
  useEffect(() => {
    if (!jobID || loadedJobRef.current === jobID) return
    loadedJobRef.current = jobID

    let tRaw = ''
    let tAnim = ''
    let tSub = ''

    engine.batch(() => {
      const existing = engine.getProject().tracks
      for (const tr of existing) {
        engine.removeTrack(tr.id)
      }
      const rawTrack = engine.addTrack('video', { name: 'Raw Presenter' })
      const animTrack = engine.addTrack('video', { name: 'AI Animation Cutaways' })
      const subTrack = engine.addTrack('elements', { name: 'Subtitles' })

      tRaw = rawTrack.id
      tAnim = animTrack.id
      tSub = subTrack.id

      engine.addClip({
        type: 'video',
        trackId: rawTrack.id,
        name: 'Raw Presenter Video',
        src: rawVideoUrl,
        startFrame: 0,
        durationFrames: secondsToFrames(effectiveDur, FPS),
      })
    }, 'Initialize Reel Studio timeline')

    setRawTrackId(tRaw)
    setAnimTrackId(tAnim)
    setSubTrackId(tSub)
    setTimeout(() => timelineRef.current?.fitToWindow(), 120)
  }, [jobID, engine, rawVideoUrl, effectiveDur])

  // Sync Raw Presenter duration & Subtitles track whenever transcript arrives
  useEffect(() => {
    if (!rawTrackId || !subTrackId || !transcript?.transcript.segments) return
    const sig = `${jobID}:${transcript.transcript.segments.length}:${effectiveDur.toFixed(2)}`
    if (loadedTranscriptRef.current === sig) return
    loadedTranscriptRef.current = sig

    engine.batch(() => {
      const rawClips = engine.getClipsOnTrack(rawTrackId)
      if (rawClips.length > 0) {
        engine.trimClip(rawClips[0].id, rawTrackId, 0, secondsToFrames(effectiveDur, FPS))
      }

      const oldSubs = engine.getClipsOnTrack(subTrackId)
      for (const c of oldSubs) {
        engine.removeClip(c.id, subTrackId)
      }
      for (const seg of transcript.transcript.segments) {
        const sf = secondsToFrames(seg.start, FPS)
        const df = Math.max(15, secondsToFrames(seg.end - seg.start, FPS))
        engine.addClip({
          type: 'text',
          trackId: subTrackId,
          name: seg.text.slice(0, 28),
          startFrame: sf,
          durationFrames: df,
          text: {
            content: seg.text,
            fontSize: 42,
            color: '#ffffff',
            textAlign: 'center',
          },
        })
      }
    }, 'Load transcript subtitles')

    setTimeout(() => timelineRef.current?.fitToWindow(), 100)
  }, [jobID, rawTrackId, subTrackId, transcript, effectiveDur, engine])

  // Sync generated storyboard scenes onto Track 2 when available
  useEffect(() => {
    if (!animTrackId || scenes.length === 0) return
    const sig = scenes.map((s) => `${s.scene_id}:${s.display_mode}:${s.regen_count ?? 0}`).join('|')
    if (loadedScenesSigRef.current === sig) return
    loadedScenesSigRef.current = sig

    const nextMeta: Record<string, ClipMeta> = {}
    engine.batch(() => {
      const prevClips = engine.getClipsOnTrack(animTrackId)
      for (const c of prevClips) {
        engine.removeClip(c.id, animTrackId)
      }
      for (const sc of scenes) {
        if (sc.display_mode === 'presenter_only') continue
        const sf = secondsToFrames(sc.start_sec, FPS)
        const df = Math.max(15, secondsToFrames(sc.end_sec - sc.start_sec, FPS))
        const mode = (sc.display_mode as ClipMeta['display_mode']) || 'split_screen'

        const clip = sc.preview_url
          ? engine.addClip({
              type: 'image',
              trackId: animTrackId,
              name: `#${sc.index} ${mode}`,
              src: `${sc.preview_url}?v=${sc.regen_count ?? 0}`,
              startFrame: sf,
              durationFrames: df,
            })
          : engine.addClip({
              type: 'shape',
              trackId: animTrackId,
              name: `#${sc.index} ${mode}`,
              startFrame: sf,
              durationFrames: df,
              shape: {
                shapeKind: 'rect',
                shapeFill: mode === 'full_animation' ? '#7c3aed' : '#4f46e5',
              },
            })

        nextMeta[clip.id] = {
          display_mode: mode,
          prompt: sc.description,
          scene_id: sc.scene_id,
        }
      }
    }, 'Load storyboard cutaways')

    setClipMeta((prev) => ({ ...prev, ...nextMeta }))
  }, [animTrackId, scenes, engine])

  const addCutawayClip = (startSec: number, endSec: number, prompt = '') => {
    if (!animTrackId) return
    const sf = Math.max(0, secondsToFrames(startSec, FPS))
    const df = Math.max(15, secondsToFrames(Math.max(0.5, endSec - startSec), FPS))
    const clip = engine.addClip({
      type: 'shape',
      trackId: animTrackId,
      name: prompt ? prompt.slice(0, 24) : 'AI Cutaway',
      startFrame: sf,
      durationFrames: df,
      shape: {
        shapeKind: 'rect',
        shapeFill: '#6366f1',
      },
    })
    setClipMeta((prev) => ({
      ...prev,
      [clip.id]: {
        display_mode: 'split_screen',
        prompt,
      },
    }))
    useSelectionStore.getState().selectClip(clip.id)
  }

  const selectedClipInfo = useMemo(() => {
    const firstId = Array.from(selectedClipIds)[0]
    if (!firstId) return null
    const found = engine.findClip(firstId)
    if (!found) return null
    return {
      ...found,
      meta: clipMeta[firstId],
    }
  }, [selectedClipIds, engine, clipMeta, tracks])

  const handleSplitSelected = () => {
    if (!selectedClipInfo) return
    const splitIds = engine.splitClip(selectedClipInfo.clip.id, selectedClipInfo.trackId, currentFrame)
    if (splitIds && selectedClipInfo.meta) {
      const [idA, idB] = splitIds
      setClipMeta((prev) => ({
        ...prev,
        [idA]: { ...selectedClipInfo.meta! },
        [idB]: { ...selectedClipInfo.meta! },
      }))
    }
  }

  const handleDeleteSelected = () => {
    if (!selectedClipInfo) return
    engine.removeClip(selectedClipInfo.clip.id, selectedClipInfo.trackId)
  }

  const handleConfirmTimeline = async () => {
    if (!animTrackId) return
    setLocalError('')
    setConfirming(true)
    try {
      const animClips = engine.getClipsOnTrack(animTrackId)
      const selections: ManualTimelineSelection[] = animClips.map((c) => {
        const meta = clipMeta[c.id]
        return {
          start_sec: Number(framesToSeconds(c.startFrame, FPS).toFixed(2)),
          end_sec: Number(framesToSeconds(c.startFrame + c.durationFrames, FPS).toFixed(2)),
          display_mode: meta?.display_mode || 'split_screen',
          prompt: meta?.prompt || '',
        }
      })
      await api.confirmTimeline(jobID, selections)
      onConfirmed()
    } catch (e) {
      setLocalError((e as Error).message)
    } finally {
      setConfirming(false)
    }
  }

  const isManualWait = stage === 'awaiting_timeline'
  const currentSec = framesToSeconds(currentFrame, FPS)
  const animClipCount = animTrackId ? engine.getClipsOnTrack(animTrackId).length : 0

  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
        <h2 className="card-title" style={{ margin: 0 }}>
          <Film size={18} /> {isManualWait ? 'Elah NLE Timeline — Mark Animation Ranges' : 'Elah NLE Timeline Studio'}
        </h2>

        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          {stage === 'completed' && (
            <button
              className="btn"
              onClick={() => setPreviewMode((m) => (m === 'final' ? 'elah' : 'final'))}
            >
              {previewMode === 'final' ? 'Switch to Live Timeline Preview' : 'Switch to Rendered Final MP4'}
            </button>
          )}
          <span className="muted" style={{ fontVariantNumeric: 'tabular-nums', fontSize: 13 }}>
            {currentSec.toFixed(1)}s / {effectiveDur.toFixed(1)}s
          </span>
        </div>
      </div>

      {localError && <div className="error-banner">{localError}</div>}

      {/* Viewport + Quick Controls */}
      <div style={{ display: 'grid', gridTemplateColumns: '280px 1fr', gap: 16, alignItems: 'start', marginBottom: 12 }}>
        <div style={{ background: '#000', borderRadius: 10, overflow: 'hidden', border: '1px solid var(--border)', aspectRatio: '9/16', maxHeight: 380 }}>
          {previewMode === 'final' && stage === 'completed' ? (
            <video src={finalVideoUrl} controls style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
          ) : (
            <Preview enableAudio style={{ width: '100%', height: '100%' }} />
          )}
        </div>

        <div style={{ display: 'grid', gap: 10 }}>
          {/* NLE Transport & Editing Toolbar */}
          <div className="row" style={{ flexWrap: 'wrap', gap: 6, background: 'var(--surface-2)', padding: 8, borderRadius: 8, border: '1px solid var(--border)' }}>
            <button className="btn" onClick={togglePlayPause} title="Play / Pause">
              {isPlaying ? <Pause size={14} /> : <Play size={14} />}
              {isPlaying ? 'Pause' : 'Play'}
            </button>
            <button className="btn" disabled={!engine.canUndo()} onClick={() => engine.undo()} title="Undo">
              <Undo2 size={14} /> Undo
            </button>
            <button className="btn" disabled={!engine.canRedo()} onClick={() => engine.redo()} title="Redo">
              <Redo2 size={14} /> Redo
            </button>
            <button className="btn" disabled={!selectedClipInfo} onClick={handleSplitSelected} title="Split selected clip at playhead">
              <Scissors size={14} /> Split
            </button>
            <button className="btn btn-danger" disabled={!selectedClipInfo || selectedClipInfo.trackId === rawTrackId || selectedClipInfo.trackId === subTrackId} onClick={handleDeleteSelected} title="Delete selected cutaway">
              <Trash2 size={14} />
            </button>
            <div style={{ flex: 1 }} />
            <button className="btn" onClick={() => timelineRef.current?.zoomAtAnchor(Math.max(0.25, zoom * 0.75))} title="Zoom Out">
              <ZoomOut size={14} />
            </button>
            <button className="btn" onClick={() => timelineRef.current?.fitToWindow()} title="Fit Timeline">
              <Maximize2 size={14} /> Fit
            </button>
            <button className="btn" onClick={() => timelineRef.current?.zoomAtAnchor(Math.min(10, zoom * 1.35))} title="Zoom In">
              <ZoomIn size={14} />
            </button>
            <button className="btn btn-primary" onClick={() => addCutawayClip(currentSec, Math.min(effectiveDur, currentSec + 3))}>
              <Plus size={14} /> Add Cutaway (3s)
            </button>
          </div>

          {/* Quick-add from Transcript */}
          {isManualWait && transcript?.transcript.segments && transcript.transcript.segments.length > 0 && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', padding: '6px 10px', background: 'var(--surface-2)', borderRadius: 8, border: '1px solid var(--border)' }}>
              <span className="muted" style={{ fontSize: 12, alignSelf: 'center' }}>Quick-add transcript range:</span>
              {transcript.transcript.segments.map((seg, i) => (
                <button
                  key={i}
                  className="btn"
                  style={{ padding: '3px 8px', fontSize: 11 }}
                  onClick={() => addCutawayClip(seg.start, seg.end, seg.text)}
                >
                  + {seg.start.toFixed(1)}s–{seg.end.toFixed(1)}s
                </button>
              ))}
            </div>
          )}

          {/* Selected Cutaway Clip Inspector */}
          {selectedClipInfo && selectedClipInfo.trackId === animTrackId ? (
            <div style={{ background: 'var(--surface-2)', padding: 12, borderRadius: 10, border: '1px solid var(--border)', display: 'grid', gap: 8 }}>
              <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                <strong style={{ fontSize: 13 }}>
                  Selected Cutaway ({framesToSeconds(selectedClipInfo.clip.startFrame, FPS).toFixed(1)}s –{' '}
                  {framesToSeconds(selectedClipInfo.clip.startFrame + selectedClipInfo.clip.durationFrames, FPS).toFixed(1)}s)
                </strong>
                <select
                  className="select"
                  value={selectedClipInfo.meta?.display_mode || 'split_screen'}
                  onChange={(e) => {
                    const mode = e.target.value as ClipMeta['display_mode']
                    setClipMeta((prev) => ({
                      ...prev,
                      [selectedClipInfo.clip.id]: {
                        ...(prev[selectedClipInfo.clip.id] || { prompt: '' }),
                        display_mode: mode,
                      },
                    }))
                  }}
                >
                  <option value="split_screen">Split Screen</option>
                  <option value="full_animation">Full Animation</option>
                  <option value="picture_in_picture">Picture-in-Picture</option>
                </select>
              </div>

              {isManualWait ? (
                <textarea
                  className="textarea"
                  rows={2}
                  placeholder="Describe what AI should animate in this range (e.g. 'The monkey Prince Dubey wearing sunglasses jumping on a tree')..."
                  value={selectedClipInfo.meta?.prompt || ''}
                  onChange={(e) => {
                    const val = e.target.value
                    setClipMeta((prev) => ({
                      ...prev,
                      [selectedClipInfo.clip.id]: {
                        ...(prev[selectedClipInfo.clip.id] || { display_mode: 'split_screen' }),
                        prompt: val,
                      },
                    }))
                  }}
                />
              ) : (
                selectedClipInfo.meta?.scene_id && (
                  <div className="row" style={{ gap: 8 }}>
                    <input
                      className="input"
                      style={{ flex: 1 }}
                      placeholder="Follow-up prompt for this clip (e.g. 'make the monkey wear sunglasses' or 'sunset lighting')..."
                      value={refineText}
                      onChange={(e) => setRefineText(e.target.value)}
                    />
                    <button
                      className="btn"
                      disabled={busyScene === selectedClipInfo.meta.scene_id || !refineText.trim()}
                      onClick={async () => {
                        await onRefineScene(selectedClipInfo.meta!.scene_id!, refineText.trim())
                        setRefineText('')
                      }}
                    >
                      <Wand2 size={14} /> {busyScene === selectedClipInfo.meta.scene_id ? 'Updating...' : 'Apply Prompt & Regenerate'}
                    </button>
                  </div>
                )
              )}
            </div>
          ) : (
            <div className="muted" style={{ fontSize: 12, padding: '8px 10px', background: 'var(--surface-2)', borderRadius: 8 }}>
              Drag, trim edges, split, or select any cutaway clip on the <strong>AI Animation Cutaways</strong> track below. Gaps automatically play your raw presenter video + subtitles.
            </div>
          )}

          {/* Action CTA */}
          <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
            {isManualWait ? (
              <button className="btn btn-primary" disabled={confirming} onClick={handleConfirmTimeline}>
                <Sparkles size={14} />{' '}
                {confirming ? 'Starting Generation...' : `Generate ${animClipCount} Animated Clip${animClipCount === 1 ? '' : 's'} & Render Video`}
              </button>
            ) : (
              scenes.length > 0 && (
                <button className="btn btn-primary" disabled={rerendering} onClick={onReRender}>
                  <RefreshCw size={14} /> {rerendering ? 'Re-rendering...' : 'Re-render Final Video'}
                </button>
              )
            )}
          </div>
        </div>
      </div>

      {/* Elah Multi-Track NLE Timeline (filmstrips, waveforms, drag/trim/split/zoom) */}
      <div style={{ height: 260, borderRadius: 10, overflow: 'hidden', border: '1px solid var(--border)', background: '#0b1020' }}>
        <Timeline ref={timelineRef} fps={FPS} compactSidebar />
      </div>
    </div>
  )
}
