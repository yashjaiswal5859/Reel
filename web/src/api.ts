export interface StageDetail {
  stage: string
  label: string
  state: 'completed' | 'in_progress' | 'pending' | 'failed' | 'cancelled'
  artifact_key?: string
}

export interface JobStagesResponse {
  job_id: string
  stage: string
  progress: number
  error?: string
  stages: StageDetail[]
}

export interface StylePreset {
  style: string
  prompt_directive: string
  negative_prompt: string
}

export interface SceneCard {
  scene_id: string
  index: number
  start_sec: number
  end_sec: number
  duration_sec: number
  transcript_text: string
  visual_type: string
  display_mode?: 'presenter_only' | 'split_screen' | 'full_animation' | 'picture_in_picture'
  description: string
  location: string
  character_ids: string[]
  objects: string[]
  actions: string[]
  camera_motion: string
  transition: string
  prompt?: string
  image_key?: string
  regen_count?: number
  preview_url?: string
}

export interface StoryboardScenesResponse {
  job_id: string
  style: string
  title: string
  summary: string
  quality: { valid: boolean; issues?: string[] }
  scenes: SceneCard[]
}

export interface TranscriptSegment {
  text: string
  start: number
  end: number
  words?: { text: string; start: number; end: number }[]
}

export interface StoredTranscript {
  transcript: {
    provider: string
    model: string
    language: string
    text: string
    duration: number
    segments: TranscriptSegment[]
  }
  quality: { valid: boolean; warnings?: string[] }
}

export interface SubtitleStyle {
  animation: string
  font_name: string
  font_size: number
  primary_color: string
  highlight_color: string
  outline_color: string
  position: string
  max_words_per_line: number
}

export interface SubtitleTrack {
  style: SubtitleStyle
  cues: { index: number; start: number; end: number; text: string }[]
}

export interface CostEstimate {
  estimated_usd: number
  estimated_credits: number
  breakdown: {
    asr_usd: number
    llm_usd: number
    imagegen_usd: number
    videogen_usd?: number
    compute_usd: number
  }
  assumptions: {
    duration_sec: number
    scene_count: number
    character_count: number
    quality: string
    asr_provider: string
    llm_provider: string
    imagegen_provider: string
    total_images: number
  }
}

export interface UploadConfig {
  keywords?: string
  subtitle_language?: 'auto' | 'hinglish' | 'en' | 'hi'
  direction_mode?: 'auto' | 'manual'
  style?: string
  animation_mode?: 'procedural' | 'ai_video'
  aspect_ratio?: '9:16' | '16:9' | '1:1'
  layout?: 'vertical_40_60' | 'vertical_50_50' | 'horizontal_40_60' | 'horizontal_50_50'
  quality?: '720p' | '1080p' | '4k'
  subtitle_animation?: string
}

export interface JobStatusResponse {
  job_id: string
  stage: string
  progress: number
  input_key: string
  final_video_key?: string
  metadata?: { duration_sec: number; width: number; height: number; fps: number }
  error?: string
}

export interface ManualTimelineSelection {
  id?: string
  start_sec: number
  end_sec: number
  display_mode: 'split_screen' | 'full_animation' | 'picture_in_picture'
  prompt: string
}

async function reqJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`)
  }
  return data as T
}

export const api = {
  health: () => reqJSON<{ status: string; service: string }>('/health'),

  listStyles: () => reqJSON<{ styles: StylePreset[] }>('/api/v1/styles'),

  estimateCost: (body: { duration_sec: number; quality?: string; scene_count?: number; animation_mode?: string }) =>
    reqJSON<CostEstimate>('/api/v1/estimate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),

  uploadVideo: (
    file: File,
    onProgress?: (pct: number) => void,
    cfg?: UploadConfig,
  ): Promise<{ job_id: string; stage: string }> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open('POST', '/api/v1/jobs/upload')
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) {
          onProgress(Math.round((e.loaded / e.total) * 100))
        }
      }
      xhr.onload = () => {
        try {
          const data = JSON.parse(xhr.responseText || '{}')
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(data)
          } else {
            reject(new Error(data.error || `Upload failed (${xhr.status})`))
          }
        } catch {
          reject(new Error(`Upload failed (${xhr.status})`))
        }
      }
      xhr.onerror = () => reject(new Error('Network error during upload'))
      const form = new FormData()
      if (cfg?.keywords?.trim()) form.append('keywords', cfg.keywords.trim())
      if (cfg?.subtitle_language) form.append('subtitle_language', cfg.subtitle_language)
      if (cfg?.direction_mode) form.append('direction_mode', cfg.direction_mode)
      if (cfg?.style) form.append('style', cfg.style)
      if (cfg?.animation_mode) form.append('animation_mode', cfg.animation_mode)
      if (cfg?.aspect_ratio) form.append('aspect_ratio', cfg.aspect_ratio)
      if (cfg?.layout) form.append('layout', cfg.layout)
      if (cfg?.quality) form.append('quality', cfg.quality)
      if (cfg?.subtitle_animation) form.append('subtitle_animation', cfg.subtitle_animation)
      form.append('video', file)
      xhr.send(form)
    }),

  getStages: (jobID: string) => reqJSON<JobStagesResponse>(`/api/v1/jobs/${encodeURIComponent(jobID)}/stages`),

  getJobStatus: (jobID: string) => reqJSON<JobStatusResponse>(`/api/v1/jobs/${encodeURIComponent(jobID)}`),

  confirmTimeline: (jobID: string, selections: ManualTimelineSelection[]) =>
    reqJSON<{ job_id: string; status: string }>(`/api/v1/jobs/${encodeURIComponent(jobID)}/timeline/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selections }),
    }),

  reRender: (jobID: string, body?: { animation_mode?: string; selections?: ManualTimelineSelection[] }) =>
    reqJSON<{ job_id: string; render_id: string; status: string }>(`/api/v1/jobs/${encodeURIComponent(jobID)}/render`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }),

  cancelJob: (jobID: string) =>
    reqJSON<{ job_id: string; status: string }>(`/api/v1/jobs/${encodeURIComponent(jobID)}`, { method: 'DELETE' }),

  getJobCost: (jobID: string) =>
    reqJSON<{ job_id: string; is_actual: boolean; estimate: CostEstimate }>(
      `/api/v1/jobs/${encodeURIComponent(jobID)}/cost`,
    ),

  getScenes: (jobID: string) =>
    reqJSON<StoryboardScenesResponse>(`/api/v1/jobs/${encodeURIComponent(jobID)}/storyboard/scenes`),

  patchScene: (
    jobID: string,
    sceneID: string,
    patch: Partial<{
      description: string
      duration_sec: number
      visual_type: string
      display_mode: string
      camera_motion: string
      transition: string
      actions: string[]
    }>,
  ) =>
    reqJSON<{ scene: SceneCard }>(
      `/api/v1/jobs/${encodeURIComponent(jobID)}/storyboard/scenes/${encodeURIComponent(sceneID)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      },
    ),

  regenerateScene: (jobID: string, sceneID: string, opts?: { prompt?: string; refine_prompt?: string }) =>
    reqJSON<{ scene: SceneCard }>(
      `/api/v1/jobs/${encodeURIComponent(jobID)}/storyboard/scenes/${encodeURIComponent(sceneID)}/regenerate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(opts || {}),
      },
    ),

  updateStoryboardStyle: (jobID: string, style: string) =>
    reqJSON<{ job_id: string; style: string }>(`/api/v1/jobs/${encodeURIComponent(jobID)}/storyboard/style`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ style }),
    }),

  getTranscript: (jobID: string) =>
    reqJSON<StoredTranscript>(`/api/v1/jobs/${encodeURIComponent(jobID)}/transcript`),

  updateTranscript: (jobID: string, transcript: StoredTranscript['transcript']) =>
    reqJSON<StoredTranscript>(`/api/v1/jobs/${encodeURIComponent(jobID)}/transcript`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(transcript),
    }),

  getSubtitles: (jobID: string) =>
    reqJSON<SubtitleTrack>(`/api/v1/jobs/${encodeURIComponent(jobID)}/subtitles`),

  updateSubtitleStyle: (jobID: string, style: SubtitleStyle) =>
    reqJSON<SubtitleTrack>(`/api/v1/jobs/${encodeURIComponent(jobID)}/subtitles/style`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(style),
    }),

  downloadUrl: (jobID: string) => `/api/v1/jobs/${encodeURIComponent(jobID)}/download`,
}
