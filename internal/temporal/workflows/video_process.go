package workflows

import (
	"time"

	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"
	"reel/internal/composition"
	"reel/internal/media"
	"reel/internal/story"
	"reel/internal/subtitles"
	"reel/internal/temporal/activities"
)

const (
	QueryJobStatus        = "status"
	SignalConfirmTimeline = "confirm_timeline"
)

// ConfirmTimelineSignal delivers user-selected animation ranges for manual direction mode.
type ConfirmTimelineSignal struct {
	Selections []activities.ManualTimelineSelection `json:"selections"`
}

// VideoJobInput starts a stateless upload-to-result video processing workflow.
type VideoJobInput struct {
	JobID             string                    `json:"job_id"`
	InputKey          string                    `json:"input_key"`
	Keywords          []string                  `json:"keywords,omitempty"`
	SubtitleLanguage  string                    `json:"subtitle_language,omitempty"` // "auto" | "hinglish" | "en" | "hi"
	DirectionMode     string                    `json:"direction_mode,omitempty"`    // "auto" | "manual"
	Style             story.VisualStyle         `json:"style,omitempty"`
	AnimationMode     string                    `json:"animation_mode,omitempty"` // "procedural" | "ai_video"
	SubtitleAnimation string                    `json:"subtitle_animation,omitempty"`
	ExportConfig      *composition.ExportConfig `json:"export_config,omitempty"`
}

// VideoProcessingWorkflow orchestrates video preprocessing (and future AI stages).
func VideoProcessingWorkflow(ctx workflow.Context, input VideoJobInput) (*media.JobStatus, error) {
	status := media.JobStatus{
		JobID:    input.JobID,
		Stage:    media.StagePreprocessing,
		Progress: 10,
		InputKey: input.InputKey,
	}

	if err := workflow.SetQueryHandler(ctx, QueryJobStatus, func() (media.JobStatus, error) {
		return status, nil
	}); err != nil {
		return nil, err
	}

	ao := workflow.ActivityOptions{
		StartToCloseTimeout: 5 * time.Minute,
		RetryPolicy: &temporal.RetryPolicy{
			InitialInterval:        2 * time.Second,
			BackoffCoefficient:     2.0,
			MaximumInterval:        30 * time.Second,
			MaximumAttempts:        3,
			NonRetryableErrorTypes: []string{"InvalidMediaError", "ConfigError"},
		},
	}
	actCtx := workflow.WithActivityOptions(ctx, ao)

	prepIn := activities.PreprocessInput{
		JobID:    input.JobID,
		InputKey: input.InputKey,
	}

	var meta media.VideoMetadata
	var prepActs *activities.PreprocessActivities
	if err := workflow.ExecuteActivity(actCtx, prepActs.InspectVideo, prepIn).Get(ctx, &meta); err != nil {
		status.Stage = media.StageFailed
		status.Error = err.Error()
		return &status, err
	}
	status.Metadata = &meta
	status.Progress = 35

	var prepOut activities.PreprocessOutput
	if err := workflow.ExecuteActivity(actCtx, prepActs.ExtractAudioAndPreview, prepIn).Get(ctx, &prepOut); err != nil {
		status.Stage = media.StageFailed
		status.Error = err.Error()
		return &status, err
	}

	status.AudioKey = prepOut.AudioKey
	status.PreviewKey = prepOut.PreviewKey
	status.Stage = media.StageTranscribing
	status.Progress = 65

	var asrOut activities.TranscribeOutput
	var asrActs *activities.ASRActivities
	if err := workflow.ExecuteActivity(actCtx, asrActs.TranscribeAudio, activities.TranscribeInput{
		JobID:          input.JobID,
		AudioKey:       prepOut.AudioKey,
		OutputLanguage: input.SubtitleLanguage,
		Keywords:       input.Keywords,
	}).Get(ctx, &asrOut); err != nil {
		status.Stage = media.StageFailed
		status.Error = err.Error()
		return &status, err
	}

	status.TranscriptKey = asrOut.TranscriptKey
	status.Stage = media.StageGeneratingSubtitles
	status.Progress = 80

	var subStyle *subtitles.StyleConfig
	if input.SubtitleAnimation != "" {
		cfg := subtitles.DefaultStyle()
		cfg.Template = input.SubtitleAnimation
		subStyle = &cfg
	}

	var subOut activities.SubtitleOutput
	var subActs *activities.SubtitleActivities
	if err := workflow.ExecuteActivity(actCtx, subActs.GenerateSubtitles, activities.SubtitleInput{
		JobID:         input.JobID,
		TranscriptKey: asrOut.TranscriptKey,
		Metadata:      &meta,
		Style:         subStyle,
	}).Get(ctx, &subOut); err != nil {
		status.Stage = media.StageFailed
		status.Error = err.Error()
		return &status, err
	}

	status.SubtitlesKey = subOut.SubtitlesKey
	status.SubtitlesASSKey = subOut.SubtitlesASSKey

	var storyOut activities.StoryOutput
	var storyActs *activities.StoryActivities
	if input.DirectionMode == "manual" {
		status.Stage = media.StageAwaitingTimeline
		status.Progress = 85

		var sig ConfirmTimelineSignal
		workflow.GetSignalChannel(ctx, SignalConfirmTimeline).Receive(ctx, &sig)

		status.Stage = media.StageGeneratingStoryboard
		status.Progress = 90
		if err := workflow.ExecuteActivity(actCtx, storyActs.BuildManualStoryboard, activities.ManualStoryInput{
			JobID:            input.JobID,
			TranscriptKey:    asrOut.TranscriptKey,
			VideoDurationSec: meta.DurationSec,
			Style:            input.Style,
			Selections:       sig.Selections,
		}).Get(ctx, &storyOut); err != nil {
			status.Stage = media.StageFailed
			status.Error = err.Error()
			return &status, err
		}
	} else {
		status.Stage = media.StageGeneratingStoryboard
		status.Progress = 90
		if err := workflow.ExecuteActivity(actCtx, storyActs.GenerateStoryboard, activities.StoryInput{
			JobID:            input.JobID,
			TranscriptKey:    asrOut.TranscriptKey,
			VideoDurationSec: meta.DurationSec,
			Style:            input.Style,
		}).Get(ctx, &storyOut); err != nil {
			status.Stage = media.StageFailed
			status.Error = err.Error()
			return &status, err
		}
	}

	status.StoryboardKey = storyOut.StoryboardKey
	status.Stage = media.StageGeneratingImages
	status.Progress = 92

	imgIn := activities.ImageGenInput{
		JobID:         input.JobID,
		StoryboardKey: storyOut.StoryboardKey,
		Width:         1024,
		Height:        1024,
	}
	var imgActs *activities.ImageActivities

	var charImgOut activities.ImageGenOutput
	if err := workflow.ExecuteActivity(actCtx, imgActs.GenerateCharacterRefs, imgIn).Get(ctx, &charImgOut); err != nil {
		status.Stage = media.StageFailed
		status.Error = err.Error()
		return &status, err
	}

	status.Progress = 90
	var sceneImgOut activities.ImageGenOutput
	if err := workflow.ExecuteActivity(actCtx, imgActs.GenerateSceneImages, imgIn).Get(ctx, &sceneImgOut); err != nil {
		status.Stage = media.StageFailed
		status.Error = err.Error()
		return &status, err
	}

	status.Stage = media.StageAnimating
	status.Progress = 95

	var animOut activities.AnimationOutput
	var animActs *activities.AnimationActivities
	if err := workflow.ExecuteActivity(actCtx, animActs.RenderAnimation, activities.AnimationInput{
		JobID:         input.JobID,
		StoryboardKey: storyOut.StoryboardKey,
		AnimationMode: input.AnimationMode,
		Width:         1080,
		Height:        1080,
		FPS:           30,
	}).Get(ctx, &animOut); err != nil {
		status.Stage = media.StageFailed
		status.Error = err.Error()
		return &status, err
	}

	status.AnimationKey = animOut.AnimationVideoKey
	status.Stage = media.StageComposing
	status.Progress = 98

	exportCfg := composition.DefaultExportConfig()
	if input.ExportConfig != nil {
		exportCfg = *input.ExportConfig
	}

	var compOut activities.ComposeOutput
	var compActs *activities.ComposeActivities
	if err := workflow.ExecuteActivity(actCtx, compActs.ComposeFinalVideo, activities.ComposeInput{
		JobID:             input.JobID,
		InputKey:          input.InputKey,
		AnimationVideoKey: animOut.AnimationVideoKey,
		SubtitlesASSKey:   subOut.SubtitlesASSKey,
		StoryboardKey:     storyOut.StoryboardKey,
		ExpectedDuration:  meta.DurationSec,
		ExportConfig:      exportCfg,
	}).Get(ctx, &compOut); err != nil {
		status.Stage = media.StageFailed
		status.Error = err.Error()
		return &status, err
	}

	status.FinalVideoKey = compOut.FinalVideoKey
	status.Stage = media.StageCompleted
	status.Progress = 100

	return &status, nil
}

// ReRenderInput re-renders animation and final composition after timeline/scene prompt edits.
type ReRenderInput struct {
	JobID            string                               `json:"job_id"`
	InputKey         string                               `json:"input_key"`
	TranscriptKey    string                               `json:"transcript_key,omitempty"`
	StoryboardKey    string                               `json:"storyboard_key"`
	SubtitlesASSKey  string                               `json:"subtitles_ass_key"`
	AnimationMode    string                               `json:"animation_mode,omitempty"`
	ExpectedDuration float64                              `json:"expected_duration_sec"`
	ExportConfig     *composition.ExportConfig            `json:"export_config,omitempty"`
	Selections       []activities.ManualTimelineSelection `json:"selections,omitempty"`
}

// ReRenderWorkflow re-runs animation rendering and final composition for an existing job.
func ReRenderWorkflow(ctx workflow.Context, input ReRenderInput) (*media.JobStatus, error) {
	status := media.JobStatus{
		JobID:           input.JobID,
		Stage:           media.StageAnimating,
		Progress:        95,
		InputKey:        input.InputKey,
		StoryboardKey:   input.StoryboardKey,
		SubtitlesASSKey: input.SubtitlesASSKey,
	}

	if err := workflow.SetQueryHandler(ctx, QueryJobStatus, func() (media.JobStatus, error) {
		return status, nil
	}); err != nil {
		return nil, err
	}

	ao := workflow.ActivityOptions{
		StartToCloseTimeout: 5 * time.Minute,
		RetryPolicy: &temporal.RetryPolicy{
			InitialInterval:        2 * time.Second,
			BackoffCoefficient:     2.0,
			MaximumInterval:        30 * time.Second,
			MaximumAttempts:        3,
			NonRetryableErrorTypes: []string{"InvalidMediaError", "ConfigError"},
		},
	}
	actCtx := workflow.WithActivityOptions(ctx, ao)

	if len(input.Selections) > 0 && input.TranscriptKey != "" {
		var storyActs *activities.StoryActivities
		var storyOut activities.StoryOutput
		if err := workflow.ExecuteActivity(actCtx, storyActs.MergeManualSelections, activities.ManualStoryInput{
			JobID:            input.JobID,
			TranscriptKey:    input.TranscriptKey,
			VideoDurationSec: input.ExpectedDuration,
			Selections:       input.Selections,
		}).Get(ctx, &storyOut); err != nil {
			status.Stage = media.StageFailed
			status.Error = err.Error()
			return &status, err
		}
		input.StoryboardKey = storyOut.StoryboardKey

		status.Stage = media.StageGeneratingImages
		status.Progress = 92
		var imgActs *activities.ImageActivities
		var sceneImgOut activities.ImageGenOutput
		if err := workflow.ExecuteActivity(actCtx, imgActs.GenerateSceneImages, activities.ImageGenInput{
			JobID:         input.JobID,
			StoryboardKey: input.StoryboardKey,
			Width:         1024,
			Height:        1024,
		}).Get(ctx, &sceneImgOut); err != nil {
			status.Stage = media.StageFailed
			status.Error = err.Error()
			return &status, err
		}
	}

	status.Stage = media.StageAnimating
	status.Progress = 95

	var animOut activities.AnimationOutput
	var animActs *activities.AnimationActivities
	if err := workflow.ExecuteActivity(actCtx, animActs.RenderAnimation, activities.AnimationInput{
		JobID:         input.JobID,
		StoryboardKey: input.StoryboardKey,
		AnimationMode: input.AnimationMode,
		Width:         1080,
		Height:        1080,
		FPS:           30,
	}).Get(ctx, &animOut); err != nil {
		status.Stage = media.StageFailed
		status.Error = err.Error()
		return &status, err
	}

	status.AnimationKey = animOut.AnimationVideoKey
	status.Stage = media.StageComposing
	status.Progress = 98

	exportCfg := composition.DefaultExportConfig()
	if input.ExportConfig != nil {
		exportCfg = *input.ExportConfig
	}

	var compOut activities.ComposeOutput
	var compActs *activities.ComposeActivities
	if err := workflow.ExecuteActivity(actCtx, compActs.ComposeFinalVideo, activities.ComposeInput{
		JobID:             input.JobID,
		InputKey:          input.InputKey,
		AnimationVideoKey: animOut.AnimationVideoKey,
		SubtitlesASSKey:   input.SubtitlesASSKey,
		StoryboardKey:     input.StoryboardKey,
		ExpectedDuration:  input.ExpectedDuration,
		ExportConfig:      exportCfg,
	}).Get(ctx, &compOut); err != nil {
		status.Stage = media.StageFailed
		status.Error = err.Error()
		return &status, err
	}

	status.FinalVideoKey = compOut.FinalVideoKey
	status.Stage = media.StageCompleted
	status.Progress = 100
	return &status, nil
}
