package activities

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"sort"
	"strings"

	"go.temporal.io/sdk/temporal"
	"reel/internal/ai/asr"
	"reel/internal/ai/llm"
	"reel/internal/storage"
	"reel/internal/story"
)

// StoryActivities implements Temporal activities for AI story understanding and storyboard generation.
type StoryActivities struct {
	Storage storage.Strategy
	LLM     llm.Strategy
}

// StoryInput specifies the job, transcript location, and desired visual style.
type StoryInput struct {
	JobID            string            `json:"job_id"`
	TranscriptKey    string            `json:"transcript_key"`
	VideoDurationSec float64           `json:"video_duration_sec"`
	Style            story.VisualStyle `json:"style,omitempty"`
}

// StoryOutput returns the stored storyboard key and validation summary.
type StoryOutput struct {
	StoryboardKey string              `json:"storyboard_key"`
	SceneCount    int                 `json:"scene_count"`
	Quality       story.QualityReport `json:"quality"`
	Usage         llm.Usage           `json:"usage"`
}

// StoredStoryboard is the JSON artifact saved to temporary storage.
type StoredStoryboard struct {
	Storyboard *story.Storyboard   `json:"storyboard"`
	Quality    story.QualityReport `json:"quality"`
	Provider   string              `json:"provider"`
	Model      string              `json:"model"`
	Usage      llm.Usage           `json:"usage"`
}

// GenerateStoryboard reads transcript.json, directs the storyboard, validates it, and stores storyboard.json.
func (a *StoryActivities) GenerateStoryboard(ctx context.Context, input StoryInput) (*StoryOutput, error) {
	if a.LLM == nil {
		return nil, temporal.NewNonRetryableApplicationError("llm provider not configured", "ConfigError", nil)
	}

	rc, err := a.Storage.Get(ctx, input.TranscriptKey)
	if err != nil {
		return nil, fmt.Errorf("get transcript %s: %w", input.TranscriptKey, err)
	}
	defer rc.Close()

	raw, err := io.ReadAll(io.LimitReader(rc, 10*1024*1024))
	if err != nil {
		return nil, fmt.Errorf("read transcript: %w", err)
	}

	var tdoc StoredTranscript
	if err := json.Unmarshal(raw, &tdoc); err != nil {
		return nil, fmt.Errorf("decode transcript: %w", err)
	}

	director, err := story.NewDirector(a.LLM)
	if err != nil {
		return nil, err
	}

	res, err := director.Direct(ctx, tdoc.Transcript, input.Style)
	if err != nil {
		return nil, fmt.Errorf("direct storyboard: %w", err)
	}

	quality := story.ValidateStoryboard(res.Storyboard, input.VideoDurationSec)
	doc := StoredStoryboard{
		Storyboard: res.Storyboard,
		Quality:    quality,
		Provider:   res.Provider,
		Model:      res.Model,
		Usage:      res.Usage,
	}

	payload, err := json.Marshal(doc)
	if err != nil {
		return nil, fmt.Errorf("marshal storyboard: %w", err)
	}

	sbKey := fmt.Sprintf("jobs/%s/storyboard.json", input.JobID)
	if err := a.Storage.Put(ctx, sbKey, bytes.NewReader(payload), int64(len(payload)), "application/json"); err != nil {
		return nil, fmt.Errorf("store storyboard: %w", err)
	}

	return &StoryOutput{
		StoryboardKey: sbKey,
		SceneCount:    len(res.Storyboard.Scenes),
		Quality:       quality,
		Usage:         res.Usage,
	}, nil
}

// ManualTimelineSelection represents a user-selected timeline range for AI animation.
type ManualTimelineSelection struct {
	StartSec    float64           `json:"start_sec"`
	EndSec      float64           `json:"end_sec"`
	DisplayMode story.DisplayMode `json:"display_mode"`
	Prompt      string            `json:"prompt,omitempty"`
}

// ManualStoryInput specifies user-selected timeline ranges for manual direction mode.
type ManualStoryInput struct {
	JobID            string                    `json:"job_id"`
	TranscriptKey    string                    `json:"transcript_key"`
	VideoDurationSec float64                   `json:"video_duration_sec"`
	Style            story.VisualStyle         `json:"style,omitempty"`
	Selections       []ManualTimelineSelection `json:"selections"`
}

// BuildManualStoryboard constructs a storyboard from user-selected timeline ranges,
// filling unselected gaps with presenter_only scenes and matching transcript text.
func (a *StoryActivities) BuildManualStoryboard(ctx context.Context, input ManualStoryInput) (*StoryOutput, error) {
	rc, err := a.Storage.Get(ctx, input.TranscriptKey)
	if err != nil {
		return nil, fmt.Errorf("get transcript %s: %w", input.TranscriptKey, err)
	}
	defer rc.Close()

	raw, err := io.ReadAll(io.LimitReader(rc, 10*1024*1024))
	if err != nil {
		return nil, fmt.Errorf("read transcript: %w", err)
	}

	var tdoc StoredTranscript
	if err := json.Unmarshal(raw, &tdoc); err != nil {
		return nil, fmt.Errorf("decode transcript: %w", err)
	}

	style := input.Style
	if style == "" {
		style = story.Style2DCartoon
	}

	dur := input.VideoDurationSec
	if dur <= 0 && tdoc.Transcript != nil {
		dur = tdoc.Transcript.Duration
	}
	if dur <= 0 {
		dur = 10.0
	}

	// Sort and clamp user selections, removing invalid/overlapping slices.
	sels := make([]ManualTimelineSelection, 0, len(input.Selections))
	for _, s := range input.Selections {
		if s.StartSec < 0 {
			s.StartSec = 0
		}
		if s.EndSec > dur {
			s.EndSec = dur
		}
		if s.EndSec-s.StartSec < 0.2 {
			continue
		}
		dm := story.NormalizeDisplayMode(s.DisplayMode)
		if dm == story.DisplayPresenterOnly {
			dm = story.DisplaySplitScreen
		}
		s.DisplayMode = dm
		sels = append(sels, s)
	}
	sort.Slice(sels, func(i, j int) bool {
		return sels[i].StartSec < sels[j].StartSec
	})

	var bible []story.CharacterProfile
	var analysis story.StoryAnalysis
	analysis = story.StoryAnalysis{
		Title:   "Manual Timeline Edit",
		Summary: "User-selected animation timeline ranges",
		Tone:    "dynamic",
	}
	if a.LLM != nil && tdoc.Transcript != nil && len(tdoc.Transcript.Segments) > 0 {
		if dir, err := story.NewDirector(a.LLM); err == nil {
			if resAnalysis, _, _, aErr := dir.AnalyzeStory(ctx, tdoc.Transcript); aErr == nil && resAnalysis != nil {
				analysis = *resAnalysis
				bible = resAnalysis.Characters
			}
		}
	}

	var scenes []story.Scene
	cursor := 0.0
	idx := 1

	addPresenterGap := func(start, end float64) {
		if end-start < 0.15 {
			return
		}
		scenes = append(scenes, story.Scene{
			SceneID:        fmt.Sprintf("sc_%d", idx),
			Index:          idx,
			StartSec:       start,
			EndSec:         end,
			TranscriptText: transcriptSlice(tdoc.Transcript, start, end),
			VisualType:     story.VisualStaticMotion,
			DisplayMode:    story.DisplayPresenterOnly,
			Description:    "Raw presenter video with subtitles",
			Location:       "studio",
			CameraMotion:   "static",
			Transition:     "cut",
		})
		idx++
	}

	for _, s := range sels {
		if s.StartSec < cursor {
			s.StartSec = cursor
		}
		if s.EndSec-s.StartSec < 0.2 {
			continue
		}
		if s.StartSec > cursor {
			addPresenterGap(cursor, s.StartSec)
		}
		narration := transcriptSlice(tdoc.Transcript, s.StartSec, s.EndSec)
		desc := strings.TrimSpace(s.Prompt)
		if desc == "" {
			if narration != "" {
				desc = narration
			} else {
				desc = "Expressive animated cutaway matching the story mood"
			}
		}
		var charIDs []string
		for _, ch := range bible {
			if ch.ID != "" {
				charIDs = append(charIDs, ch.ID)
			}
		}
		scenes = append(scenes, story.Scene{
			SceneID:        fmt.Sprintf("sc_%d", idx),
			Index:          idx,
			StartSec:       s.StartSec,
			EndSec:         s.EndSec,
			TranscriptText: narration,
			VisualType:     story.VisualCharacterAnimation,
			DisplayMode:    s.DisplayMode,
			Description:    desc,
			Prompt:         strings.TrimSpace(s.Prompt),
			Location:       "story scene",
			CharacterIDs:   charIDs,
			CameraMotion:   "zoom_in",
			Transition:     "fade",
		})
		idx++
		cursor = s.EndSec
	}

	if cursor < dur {
		addPresenterGap(cursor, dur)
	}
	if len(scenes) == 0 {
		addPresenterGap(0, dur)
	}

	sb := &story.Storyboard{
		Style:          style,
		Analysis:       analysis,
		CharacterBible: bible,
		Scenes:         scenes,
	}

	quality := story.ValidateStoryboard(sb, dur)
	doc := StoredStoryboard{
		Storyboard: sb,
		Quality:    quality,
		Provider:   "manual_timeline",
		Model:      "user",
	}

	payload, err := json.Marshal(doc)
	if err != nil {
		return nil, fmt.Errorf("marshal manual storyboard: %w", err)
	}

	sbKey := fmt.Sprintf("jobs/%s/storyboard.json", input.JobID)
	if err := a.Storage.Put(ctx, sbKey, bytes.NewReader(payload), int64(len(payload)), "application/json"); err != nil {
		return nil, fmt.Errorf("store manual storyboard: %w", err)
	}

	return &StoryOutput{
		StoryboardKey: sbKey,
		SceneCount:    len(scenes),
		Quality:       quality,
	}, nil
}

// MergeManualSelections updates storyboard.json with edited timeline selections while
// preserving existing ImageKey/Prompt for unchanged scenes so only new cutaways need image generation.
func (a *StoryActivities) MergeManualSelections(ctx context.Context, input ManualStoryInput) (*StoryOutput, error) {
	sbKey := fmt.Sprintf("jobs/%s/storyboard.json", input.JobID)
	var existingByRange = make(map[string]story.Scene)
	var existingSB *story.Storyboard

	if rc, err := a.Storage.Get(ctx, sbKey); err == nil {
		raw, readErr := io.ReadAll(io.LimitReader(rc, 10*1024*1024))
		rc.Close()
		if readErr == nil {
			var prevDoc StoredStoryboard
			if json.Unmarshal(raw, &prevDoc) == nil && prevDoc.Storyboard != nil {
				existingSB = prevDoc.Storyboard
				for _, sc := range prevDoc.Storyboard.Scenes {
					if sc.ImageKey != "" {
						key := fmt.Sprintf("%.2f-%.2f-%s", sc.StartSec, sc.EndSec, sc.Prompt)
						existingByRange[key] = sc
					}
				}
			}
		}
	}

	out, err := a.BuildManualStoryboard(ctx, input)
	if err != nil {
		return nil, err
	}

	// Restore preserved ImageKeys & CharacterBible if available
	if rc, err := a.Storage.Get(ctx, sbKey); err == nil {
		raw, readErr := io.ReadAll(io.LimitReader(rc, 10*1024*1024))
		rc.Close()
		if readErr == nil {
			var doc StoredStoryboard
			if json.Unmarshal(raw, &doc) == nil && doc.Storyboard != nil {
				if existingSB != nil && len(existingSB.CharacterBible) > 0 {
					doc.Storyboard.CharacterBible = existingSB.CharacterBible
					doc.Storyboard.Analysis = existingSB.Analysis
				}
				for i := range doc.Storyboard.Scenes {
					sc := &doc.Storyboard.Scenes[i]
					key := fmt.Sprintf("%.2f-%.2f-%s", sc.StartSec, sc.EndSec, sc.Prompt)
					if prev, ok := existingByRange[key]; ok {
						sc.ImageKey = prev.ImageKey
						sc.RegenCount = prev.RegenCount
						if sc.Description == "" {
							sc.Description = prev.Description
						}
					}
				}
				if payload, mErr := json.Marshal(doc); mErr == nil {
					_ = a.Storage.Put(ctx, sbKey, bytes.NewReader(payload), int64(len(payload)), "application/json")
				}
			}
		}
	}

	return out, nil
}

func transcriptSlice(t *asr.TranscribeResponse, start, end float64) string {
	if t == nil {
		return ""
	}
	var parts []string
	for _, seg := range t.Segments {
		if seg.End > start && seg.Start < end {
			if txt := strings.TrimSpace(seg.Text); txt != "" {
				parts = append(parts, txt)
			}
		}
	}
	return strings.Join(parts, " ")
}
