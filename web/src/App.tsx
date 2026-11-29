import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Clapperboard,
  DollarSign,
  Download,
  FileText,
  Film,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  Save,
  Sparkles,
  Subtitles,
  Upload,
  XCircle,
} from 'lucide-react'
import {
  api,
  CostEstimate,
  JobStagesResponse,
  JobStatusResponse,
  SceneCard,
  StoredTranscript,
  StylePreset,
  SubtitleStyle,
  UploadConfig,
} from './api'
import { TimelineEditor } from './TimelineEditor'

type TabKey = 'storyboard' | 'transcript' | 'subtitles' | 'export'

const ANIMATION_TEMPLATES = [
  'pop',
  'bounce',
  'fade',
  'slide',
  'scale',
  'typewriter',
  'kinetic',
  'karaoke',
]

const VISUAL_TYPES = [
  'character_animation',
  'environment_illustration',
  'object_animation',
  'animated_diagram',
  'chart_infographic',
  'kinetic_typography',
  'visual_metaphor',
  'static_motion',
]

const DISPLAY_MODES = [
  { value: 'presenter_only', label: 'Presenter Only' },
  { value: 'split_screen', label: 'Split Screen' },
  { value: 'full_animation', label: 'Full Animation' },
  { value: 'picture_in_picture', label: 'Picture-in-Picture' },
]

export default function App() {
  const [apiHealthy, setApiHealthy] = useState<boolean | null>(null)
  const [jobID, setJobID] = useState<string>('')
  const [jobInput, setJobInput] = useState<string>('')
  const [tab, setTab] = useState<TabKey>('storyboard')
  const [error, setError] = useState<string>('')

  // Upload + estimator state
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [localVideoUrl, setLocalVideoUrl] = useState<string>('')
  const [uploadPct, setUploadPct] = useState<number | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [sttKeywords, setSttKeywords] = useState('')
  const [subtitleLang, setSubtitleLang] = useState<'auto' | 'hinglish' | 'en' | 'hi'>('auto')
  const [directionMode, setDirectionMode] = useState<'auto' | 'manual'>('manual')
  const [uploadStyle, setUploadStyle] = useState('2d_cartoon')
  const [animationMode, setAnimationMode] = useState<'procedural' | 'ai_video'>('procedural')
  const [aspectRatio, setAspectRatio] = useState<'9:16' | '16:9' | '1:1'>('9:16')
  const [layoutMode, setLayoutMode] = useState<UploadConfig['layout']>('vertical_40_60')
  const [uploadSubAnim, setUploadSubAnim] = useState('pop')
  const fileRef = useRef<HTMLInputElement>(null)
  const [estQuality, setEstQuality] = useState<'720p' | '1080p' | '4k'>('1080p')
  const [estimate, setEstimate] = useState<CostEstimate | null>(null)

  // Active job state
  const [stages, setStages] = useState<JobStagesResponse | null>(null)
  const [jobStatus, setJobStatus] = useState<JobStatusResponse | null>(null)
  const [rerendering, setRerendering] = useState(false)
  const [styles, setStyles] = useState<StylePreset[]>([])
  const [selectedStyle, setSelectedStyle] = useState('2d_cartoon')
  const [scenes, setScenes] = useState<SceneCard[]>([])
  const [editingScene, setEditingScene] = useState<Record<string, { description: string; duration_sec: number; visual_type: string; display_mode: string }>>({})
  const [busyScene, setBusyScene] = useState<string | null>(null)

  // Transcript + Subtitles + Cost
  const [transcriptDoc, setTranscriptDoc] = useState<StoredTranscript | null>(null)
  const [subStyle, setSubStyle] = useState<SubtitleStyle>({
    animation: 'pop',
    font_name: 'Arial',
    font_size: 48,
    primary_color: '#FFFFFF',
    highlight_color: '#FFD700',
    outline_color: '#000000',
    position: 'bottom',
    max_words_per_line: 4,
  })
  const [jobCost, setJobCost] = useState<{ is_actual: boolean; estimate: CostEstimate } | null>(null)

  useEffect(() => {
    api.health().then(() => setApiHealthy(true)).catch(() => setApiHealthy(false))
    api.listStyles().then((r) => setStyles(r.styles)).catch(() => {})
  }, [])

  useEffect(() => {
    api.estimateCost({ duration_sec: 60, quality: estQuality, animation_mode: animationMode })
      .then(setEstimate)
      .catch(() => {})
  }, [estQuality, animationMode])

  const loadJobArtifacts = useCallback(async (id: string) => {
    try {
      const sb = await api.getScenes(id)
      setScenes(sb.scenes)
      setSelectedStyle(sb.style)
      const draft: Record<string, { description: string; duration_sec: number; visual_type: string; display_mode: string }> = {}
      for (const sc of sb.scenes) {
        draft[sc.scene_id] = {
          description: sc.description,
          duration_sec: Number(sc.duration_sec.toFixed(2)),
          visual_type: sc.visual_type,
          display_mode: sc.display_mode || 'split_screen',
        }
      }
      setEditingScene(draft)
    } catch {
      // storyboard not ready yet
    }

    api.getTranscript(id).then(setTranscriptDoc).catch(() => {})
    api.getSubtitles(id).then((t) => setSubStyle(t.style)).catch(() => {})
    api.getJobCost(id).then(setJobCost).catch(() => {})
  }, [])

  useEffect(() => {
    if (!jobID) return
    let active = true

    const poll = async () => {
      try {
        const [st, js] = await Promise.all([
          api.getStages(jobID),
          api.getJobStatus(jobID).catch(() => null),
        ])
        if (!active) return
        setStages(st)
        if (js) setJobStatus(js)
        if (['generating_subtitles', 'awaiting_timeline', 'storyboard_ready', 'generating_images', 'images_ready', 'animating', 'composing', 'completed'].includes(st.stage)) {
          loadJobArtifacts(jobID)
        }
      } catch (e) {
        if (active) setError((e as Error).message)
      }
    }

    poll()
    const timer = setInterval(poll, 2500)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [jobID, loadJobArtifacts])

  const handleUpload = async (file: File) => {
    setError('')
    setUploadPct(0)
    if (localVideoUrl) URL.revokeObjectURL(localVideoUrl)
    const objUrl = URL.createObjectURL(file)
    setLocalVideoUrl(objUrl)
    try {
      const res = await api.uploadVideo(file, setUploadPct, {
        keywords: sttKeywords,
        subtitle_language: subtitleLang,
        direction_mode: directionMode,
        style: uploadStyle,
        animation_mode: animationMode,
        aspect_ratio: aspectRatio,
        layout: layoutMode,
        quality: estQuality,
        subtitle_animation: uploadSubAnim,
      })
      setJobID(res.job_id)
      setJobInput(res.job_id)
      setSelectedFile(null)
      setUploadPct(null)
    } catch (e) {
      setError((e as Error).message)
      setUploadPct(null)
    }
  }

  const handleSaveScene = async (sceneID: string) => {
    const patch = editingScene[sceneID]
    if (!patch) return
    setBusyScene(sceneID)
    setError('')
    try {
      await api.patchScene(jobID, sceneID, patch)
      await loadJobArtifacts(jobID)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusyScene(null)
    }
  }

  const handleRegenerateScene = async (sceneID: string) => {
    setBusyScene(sceneID)
    setError('')
    try {
      await api.regenerateScene(jobID, sceneID)
      await loadJobArtifacts(jobID)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusyScene(null)
    }
  }

  const handleRefineScene = async (sceneID: string, refinePrompt: string) => {
    setBusyScene(sceneID)
    setError('')
    try {
      await api.regenerateScene(jobID, sceneID, { refine_prompt: refinePrompt })
      await loadJobArtifacts(jobID)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusyScene(null)
    }
  }

  const handleReRender = async (selections?: import('./api').ManualTimelineSelection[]) => {
    if (!jobID) return
    setRerendering(true)
    setError('')
    try {
      const res = await api.reRender(jobID, { animation_mode: animationMode, selections })
      const pollRender = async () => {
        for (let i = 0; i < 120; i++) {
          await new Promise((r) => setTimeout(r, 2000))
          const st = await api.getJobStatus(res.render_id)
          if (st.stage === 'completed') {
            await loadJobArtifacts(jobID)
            return
          }
          if (st.stage === 'failed' || st.stage === 'cancelled') {
            throw new Error(st.error || `Re-render ${st.stage}`)
          }
        }
      }
      await pollRender()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setRerendering(false)
    }
  }

  const handleStyleChange = async (style: string) => {
    setSelectedStyle(style)
    if (!jobID) return
    try {
      await api.updateStoryboardStyle(jobID, style)
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const handleSaveTranscript = async () => {
    if (!transcriptDoc || !jobID) return
    try {
      const updated = await api.updateTranscript(jobID, transcriptDoc.transcript)
      setTranscriptDoc(updated)
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const handleSaveSubtitles = async () => {
    if (!jobID) return
    try {
      const updated = await api.updateSubtitleStyle(jobID, subStyle)
      setSubStyle(updated.style)
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-badge">
            <Clapperboard size={20} color="#fff" />
          </span>
          Reel Studio
        </div>

        <div className="topbar-controls">
          <span className="pill">
            <span className={`dot ${apiHealthy ? 'ok' : 'err'}`} />
            {apiHealthy ? 'API Connected' : apiHealthy === false ? 'API Offline' : 'Checking...'}
          </span>

          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (jobInput.trim()) {
                setError('')
                setJobID(jobInput.trim())
              }
            }}
            style={{ display: 'flex', gap: 6 }}
          >
            <input
              className="input"
              placeholder="Load existing Job ID..."
              value={jobInput}
              onChange={(e) => setJobInput(e.target.value)}
            />
            <button className="btn" type="submit">Load</button>
          </form>

          {jobID && (
            <button
              className="btn"
              onClick={() => {
                setJobID('')
                setStages(null)
                setScenes([])
                setTranscriptDoc(null)
                setJobCost(null)
              }}
            >
              <Upload size={15} /> New Video
            </button>
          )}
        </div>
      </header>

      {error && <div className="alert-err">{error}</div>}

      {!jobID ? (
        <div className="grid-2">
          <div className="card">
            <h2 className="card-title"><Upload size={18} /> Upload Narration Video</h2>
            <div style={{ marginBottom: 14 }}>
              <label className="muted" style={{ display: 'block', marginBottom: 6 }}>
                Keywords &amp; Character Names (STT Hint — comma separated)
              </label>
              <input
                className="input"
                style={{ width: '100%' }}
                placeholder="e.g. Yash, Prince Dubey, Mumbai"
                value={sttKeywords}
                onChange={(e) => setSttKeywords(e.target.value)}
              />
              <div className="muted" style={{ marginTop: 4, fontSize: '0.76rem' }}>
                Guides speech-to-text spelling for names, Hinglish/Hindi words, and domain terms.
              </div>
            </div>
            <div
              className={`dropzone ${dragOver ? 'drag' : ''}`}
              onClick={() => fileRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault()
                setDragOver(true)
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault()
                setDragOver(false)
                const file = e.dataTransfer.files[0]
                if (file) setSelectedFile(file)
              }}
            >
              <Film size={36} color="#818cf8" style={{ marginBottom: 10 }} />
              <div style={{ fontWeight: 600, marginBottom: 6 }}>
                {selectedFile
                  ? `Selected: ${selectedFile.name} (${(selectedFile.size / (1024 * 1024)).toFixed(1)} MB)`
                  : 'Drop your MP4, MOV, WebM, or MKV here'}
              </div>
              <div className="muted">
                {selectedFile
                  ? 'Configure your Direction Mode, Keywords, and Render Config, then click Proceed below.'
                  : 'Select your video first, configure options, then click Proceed to start processing.'}
              </div>
              <input
                ref={fileRef}
                type="file"
                accept=".mp4,.mov,.webm,.mkv,.m4v"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  if (f) setSelectedFile(f)
                }}
              />
            </div>

            {selectedFile && uploadPct === null && (
              <div className="row" style={{ marginTop: 14, justifyContent: 'space-between' }}>
                <button className="btn" onClick={() => setSelectedFile(null)}>
                  Clear Selection
                </button>
                <button className="btn btn-primary" onClick={() => handleUpload(selectedFile)}>
                  <Sparkles size={15} /> Proceed
                </button>
              </div>
            )}

            {uploadPct !== null && (
              <div style={{ marginTop: 16 }}>
                <div className="row" style={{ marginBottom: 6 }}>
                  <span className="muted">Uploading video...</span>
                  <span className="muted">{uploadPct}%</span>
                </div>
                <div className="progress-bar">
                  <div className="progress-fill" style={{ width: `${uploadPct}%` }} />
                </div>
              </div>
            )}
          </div>

          <div className="card">
            <h2 className="card-title"><DollarSign size={18} /> Render Config &amp; Cost Estimator</h2>
            <div style={{ display: 'grid', gap: 12 }}>
              <label className="muted">
                Direction Mode (Who picks where animation appears?)
                <select
                  className="select"
                  style={{ width: '100%', marginTop: 6 }}
                  value={directionMode}
                  onChange={(e) => setDirectionMode(e.target.value as 'auto' | 'manual')}
                >
                  <option value="manual">Manual Timeline (Transcribe first, then you pick animation ranges)</option>
                  <option value="auto">AI Auto-Direct (AI decides everything automatically)</option>
                </select>
              </label>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <label className="muted">
                  Animation Engine
                  <select
                    className="select"
                    style={{ width: '100%', marginTop: 6 }}
                    value={animationMode}
                    onChange={(e) => setAnimationMode(e.target.value as 'procedural' | 'ai_video')}
                  >
                    <option value="procedural">Procedural FFmpeg (Fast)</option>
                    <option value="ai_video">AI Video (Kling / Minimax)</option>
                  </select>
                </label>

                <label className="muted">
                  Visual Style
                  <select
                    className="select"
                    style={{ width: '100%', marginTop: 6 }}
                    value={uploadStyle}
                    onChange={(e) => setUploadStyle(e.target.value)}
                  >
                    {(styles.length > 0
                      ? styles.map((s) => s.style)
                      : ['2d_cartoon', 'anime', 'cinematic', '3d_cartoon', 'storybook', '2d_vector']
                    ).map((st) => (
                      <option key={st} value={st}>{st}</option>
                    ))}
                  </select>
                </label>

                <label className="muted">
                  Aspect Ratio
                  <select
                    className="select"
                    style={{ width: '100%', marginTop: 6 }}
                    value={aspectRatio}
                    onChange={(e) => setAspectRatio(e.target.value as '9:16' | '16:9' | '1:1')}
                  >
                    <option value="9:16">9:16 (Reels / Shorts)</option>
                    <option value="16:9">16:9 (YouTube)</option>
                    <option value="1:1">1:1 (Square)</option>
                  </select>
                </label>

                <label className="muted">
                  Split Layout
                  <select
                    className="select"
                    style={{ width: '100%', marginTop: 6 }}
                    value={layoutMode}
                    onChange={(e) => setLayoutMode(e.target.value as UploadConfig['layout'])}
                  >
                    <option value="vertical_40_60">Vertical 60% Story / 40% You</option>
                    <option value="vertical_50_50">Vertical 50/50 Split</option>
                    <option value="horizontal_40_60">Horizontal 60% Story / 40% You</option>
                    <option value="horizontal_50_50">Horizontal 50/50 Split</option>
                  </select>
                </label>

                <label className="muted">
                  Export Quality
                  <select
                    className="select"
                    style={{ width: '100%', marginTop: 6 }}
                    value={estQuality}
                    onChange={(e) => setEstQuality(e.target.value as '720p' | '1080p' | '4k')}
                  >
                    <option value="720p">720p (Fast)</option>
                    <option value="1080p">1080p (CRF 18 High)</option>
                    <option value="4k">4K (Ultra HD)</option>
                  </select>
                </label>

                <label className="muted">
                  Subtitle Language
                  <select
                    className="select"
                    style={{ width: '100%', marginTop: 6 }}
                    value={subtitleLang}
                    onChange={(e) => setSubtitleLang(e.target.value as 'auto' | 'hinglish' | 'en' | 'hi')}
                  >
                    <option value="auto">Auto-detect (Original Language)</option>
                    <option value="hinglish">Hinglish (Romanized Hindi + English)</option>
                    <option value="en">English</option>
                    <option value="hi">Hindi (Devanagari)</option>
                  </select>
                </label>

                <label className="muted">
                  Subtitle Style
                  <select
                    className="select"
                    style={{ width: '100%', marginTop: 6 }}
                    value={uploadSubAnim}
                    onChange={(e) => setUploadSubAnim(e.target.value)}
                  >
                    {ANIMATION_TEMPLATES.map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                </label>
              </div>

              {estimate && (
                <div style={{ background: 'var(--surface-2)', padding: 14, borderRadius: 10, border: '1px solid var(--border)' }}>
                  <div className="row" style={{ marginBottom: 8 }}>
                    <span>Estimated Rate (per min · full video processed)</span>
                    <strong>${estimate.estimated_usd.toFixed(4)} ({estimate.estimated_credits} credits)</strong>
                  </div>
                  <div className="muted">
                    ~{estimate.assumptions.scene_count} scenes + {estimate.assumptions.character_count} character sheets
                    ({estimate.assumptions.total_images} images{animationMode === 'ai_video' ? ' + AI VideoGen clips' : ''})
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="card">
            <div className="row">
              <div>
                <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>
                  Job <code>{jobID}</code>
                </div>
                <div className="muted">
                  Stage: <strong>{stages?.stage || 'loading'}</strong> ({stages?.progress ?? 0}%)
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn" onClick={() => loadJobArtifacts(jobID)}>
                  <RefreshCw size={15} /> Refresh
                </button>
                {stages?.stage !== 'completed' && stages?.stage !== 'cancelled' && (
                  <button className="btn btn-danger" onClick={() => api.cancelJob(jobID)}>
                    <XCircle size={15} /> Cancel
                  </button>
                )}
              </div>
            </div>

            <div className="progress-bar" style={{ marginTop: 14 }}>
              <div className="progress-fill" style={{ width: `${stages?.progress ?? 5}%` }} />
            </div>

            {stages && (
              <div className="stages-grid">
                {stages.stages.map((s) => (
                  <div key={s.stage} className={`stage-item ${s.state}`}>
                    <div style={{ fontWeight: 600 }}>{s.label}</div>
                    <div className="muted" style={{ textTransform: 'capitalize' }}>{s.state.replace('_', ' ')}</div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="tabs">
            <button className={`tab ${tab === 'storyboard' ? 'active' : ''}`} onClick={() => setTab('storyboard')}>
              <ImageIcon size={16} /> Storyboard ({scenes.length})
            </button>
            <button className={`tab ${tab === 'transcript' ? 'active' : ''}`} onClick={() => setTab('transcript')}>
              <FileText size={16} /> Transcript
            </button>
            <button className={`tab ${tab === 'subtitles' ? 'active' : ''}`} onClick={() => setTab('subtitles')}>
              <Subtitles size={16} /> Subtitles
            </button>
            <button className={`tab ${tab === 'export' ? 'active' : ''}`} onClick={() => setTab('export')}>
              <Download size={16} /> Export & Cost
            </button>
          </div>

          {tab === 'storyboard' && (
            <div>
              <TimelineEditor
                jobID={jobID}
                stage={stages?.stage || jobStatus?.stage || ''}
                inputKey={jobStatus?.input_key}
                localVideoUrl={localVideoUrl}
                durationSec={jobStatus?.metadata?.duration_sec || transcriptDoc?.transcript.duration || 0}
                transcript={transcriptDoc}
                onTranscriptChange={setTranscriptDoc}
                scenes={scenes}
                onConfirmed={() => {
                  api.getStages(jobID).then(setStages).catch(() => {})
                }}
                onRefineScene={handleRefineScene}
                onReRender={handleReRender}
                busyScene={busyScene}
                rerendering={rerendering}
              />

              <div className="card" style={{ marginBottom: 18 }}>
                <div className="row" style={{ flexWrap: 'wrap' }}>
                  <div>
                    <strong>Visual Style</strong>
                    <div className="muted">Applies across character sheets and scene illustrations</div>
                  </div>
                  <select className="select" value={selectedStyle} onChange={(e) => handleStyleChange(e.target.value)}>
                    {styles.map((st) => (
                      <option key={st.style} value={st.style}>
                        {st.style}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {scenes.length === 0 ? (
                <div className="card muted">Storyboard scenes will appear here once the AI Story Director finishes.</div>
              ) : (
                <div className="scenes-grid">
                  {scenes.map((sc) => {
                    const edit = editingScene[sc.scene_id] || {
                      description: sc.description,
                      duration_sec: sc.duration_sec,
                      visual_type: sc.visual_type,
                      display_mode: sc.display_mode || 'split_screen',
                    }
                    const isBusy = busyScene === sc.scene_id
                    return (
                      <div key={sc.scene_id} className="scene-card">
                        <div className="scene-preview">
                          {sc.preview_url ? (
                            <img src={`${sc.preview_url}?v=${sc.regen_count ?? 0}`} alt={sc.description} />
                          ) : edit.display_mode === 'presenter_only' ? (
                            <span className="muted">Presenter Only (no animation)</span>
                          ) : (
                            <span className="muted">Pending illustration...</span>
                          )}
                        </div>
                        <div className="scene-body">
                          <div className="row">
                            <strong>Scene #{sc.index}</strong>
                            <span className="muted">{sc.start_sec.toFixed(1)}s – {sc.end_sec.toFixed(1)}s</span>
                          </div>

                          <textarea
                            className="textarea"
                            value={edit.description}
                            onChange={(e) =>
                              setEditingScene((prev) => ({
                                ...prev,
                                [sc.scene_id]: { ...edit, description: e.target.value },
                              }))
                            }
                          />

                          <div className="row">
                            <select
                              className="select"
                              style={{ flex: 1 }}
                              value={edit.visual_type}
                              onChange={(e) =>
                                setEditingScene((prev) => ({
                                  ...prev,
                                  [sc.scene_id]: { ...edit, visual_type: e.target.value },
                                }))
                              }
                            >
                              {VISUAL_TYPES.map((vt) => (
                                <option key={vt} value={vt}>{vt}</option>
                              ))}
                            </select>

                            <input
                              className="input"
                              type="number"
                              step="0.5"
                              min="0.5"
                              style={{ width: 82 }}
                              value={edit.duration_sec}
                              onChange={(e) =>
                                setEditingScene((prev) => ({
                                  ...prev,
                                  [sc.scene_id]: { ...edit, duration_sec: Number(e.target.value) },
                                }))
                              }
                            />
                            <select
                              className="select"
                              style={{ flex: 1 }}
                              value={edit.display_mode}
                              onChange={(e) =>
                                setEditingScene((prev) => ({
                                  ...prev,
                                  [sc.scene_id]: { ...edit, display_mode: e.target.value },
                                }))
                              }
                            >
                              {DISPLAY_MODES.map((dm) => (
                                <option key={dm.value} value={dm.value}>{dm.label}</option>
                              ))}
                            </select>
                          </div>

                          <div className="row">
                            <button className="btn" disabled={isBusy} onClick={() => handleSaveScene(sc.scene_id)}>
                              <Save size={14} /> Save Patch
                            </button>
                            <button className="btn btn-primary" disabled={isBusy} onClick={() => handleRegenerateScene(sc.scene_id)}>
                              {isBusy ? <Loader2 size={14} /> : <Sparkles size={14} />} Regenerate
                            </button>
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {tab === 'transcript' && (
            <div className="card">
              <div className="row" style={{ marginBottom: 14 }}>
                <h3 className="card-title" style={{ margin: 0 }}>Narration Transcript</h3>
                <button className="btn btn-primary" onClick={handleSaveTranscript} disabled={!transcriptDoc}>
                  <Save size={14} /> Save Transcript
                </button>
              </div>
              {!transcriptDoc ? (
                <div className="muted">Transcript will appear after ASR completes.</div>
              ) : (
                <div style={{ display: 'grid', gap: 10 }}>
                  {transcriptDoc.transcript.segments.map((seg, i) => (
                    <div key={i} className="row" style={{ alignItems: 'flex-start' }}>
                      <span className="muted" style={{ minWidth: 90, paddingTop: 8 }}>
                        {seg.start.toFixed(1)}s – {seg.end.toFixed(1)}s
                      </span>
                      <input
                        className="input"
                        style={{ flex: 1 }}
                        value={seg.text}
                        onChange={(e) => {
                          const next = [...transcriptDoc.transcript.segments]
                          next[i] = { ...seg, text: e.target.value }
                          setTranscriptDoc({
                            ...transcriptDoc,
                            transcript: { ...transcriptDoc.transcript, segments: next },
                          })
                        }}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === 'subtitles' && (
            <div className="card">
              <div className="row" style={{ marginBottom: 16 }}>
                <h3 className="card-title" style={{ margin: 0 }}>Subtitle Styling</h3>
                <button className="btn btn-primary" onClick={handleSaveSubtitles}>
                  <Save size={14} /> Apply Style
                </button>
              </div>
              <div className="grid-2">
                <label className="muted">
                  Animation Template
                  <select
                    className="select"
                    style={{ width: '100%', marginTop: 6 }}
                    value={subStyle.animation}
                    onChange={(e) => setSubStyle({ ...subStyle, animation: e.target.value })}
                  >
                    {ANIMATION_TEMPLATES.map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                </label>

                <label className="muted">
                  Position
                  <select
                    className="select"
                    style={{ width: '100%', marginTop: 6 }}
                    value={subStyle.position}
                    onChange={(e) => setSubStyle({ ...subStyle, position: e.target.value })}
                  >
                    <option value="bottom">Bottom</option>
                    <option value="center">Center</option>
                    <option value="top">Top</option>
                  </select>
                </label>

                <label className="muted">
                  Primary Color
                  <input
                    className="input"
                    type="color"
                    style={{ width: '100%', height: 40, marginTop: 6 }}
                    value={subStyle.primary_color}
                    onChange={(e) => setSubStyle({ ...subStyle, primary_color: e.target.value })}
                  />
                </label>

                <label className="muted">
                  Highlight Color
                  <input
                    className="input"
                    type="color"
                    style={{ width: '100%', height: 40, marginTop: 6 }}
                    value={subStyle.highlight_color}
                    onChange={(e) => setSubStyle({ ...subStyle, highlight_color: e.target.value })}
                  />
                </label>
              </div>
            </div>
          )}

          {tab === 'export' && (
            <div className="grid-2">
              <div className="card">
                <div className="row" style={{ marginBottom: 14 }}>
                  <h3 className="card-title" style={{ margin: 0 }}>Final Video</h3>
                  {stages?.stage === 'completed' && (
                    <a className="btn btn-primary" href={api.downloadUrl(jobID)} download>
                      <Download size={14} /> Download MP4
                    </a>
                  )}
                </div>
                {stages?.stage === 'completed' ? (
                  <video className="video-player" controls src={api.downloadUrl(jobID)} />
                ) : (
                  <div className="muted">Video player will appear once composition finishes.</div>
                )}
              </div>

              <div className="card">
                <h3 className="card-title"><DollarSign size={18} /> Job Cost Breakdown</h3>
                {jobCost ? (
                  <div style={{ display: 'grid', gap: 10 }}>
                    <div className="row">
                      <span className="muted">ASR</span>
                      <span>${jobCost.estimate.breakdown.asr_usd.toFixed(4)}</span>
                    </div>
                    <div className="row">
                      <span className="muted">LLM Storyboard</span>
                      <span>${jobCost.estimate.breakdown.llm_usd.toFixed(4)}</span>
                    </div>
                    <div className="row">
                      <span className="muted">Image Generation</span>
                      <span>${jobCost.estimate.breakdown.imagegen_usd.toFixed(4)}</span>
                    </div>
                    {(jobCost.estimate.breakdown.videogen_usd ?? 0) > 0 && (
                      <div className="row">
                        <span className="muted">AI Video Generation</span>
                        <span>${(jobCost.estimate.breakdown.videogen_usd ?? 0).toFixed(4)}</span>
                      </div>
                    )}
                    <div className="row">
                      <span className="muted">FFmpeg Compute</span>
                      <span>${jobCost.estimate.breakdown.compute_usd.toFixed(4)}</span>
                    </div>
                    <hr style={{ borderColor: 'var(--border)', width: '100%' }} />
                    <div className="row">
                      <strong>Total ({jobCost.is_actual ? 'Actual' : 'Projected'})</strong>
                      <strong>${jobCost.estimate.estimated_usd.toFixed(4)} ({jobCost.estimate.estimated_credits} credits)</strong>
                    </div>
                  </div>
                ) : (
                  <div className="muted">Cost breakdown loading...</div>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}
