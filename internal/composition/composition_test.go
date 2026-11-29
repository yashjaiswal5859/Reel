package composition_test

import (
	"testing"

	"reel/internal/composition"
	"reel/internal/media"
	"reel/internal/story"

	"github.com/stretchr/testify/assert"
)

func TestLayoutStrategy_VerticalAndHorizontal(t *testing.T) {
	cfg := composition.DefaultExportConfig()
	strat := composition.NewLayoutStrategy(composition.LayoutVertical4060, cfg.AspectRatio)
	layout := strat.Compute(cfg)

	assert.Equal(t, 1080, layout.TotalWidth)
	assert.Equal(t, 1920, layout.TotalHeight)
	assert.False(t, layout.Horizontal)
	assert.Equal(t, 768, layout.Presenter.Height)
	assert.Equal(t, 1152, layout.Animation.Height)

	hCfg := composition.ExportConfig{
		AspectRatio: composition.Aspect16x9,
		Quality:     composition.Quality720p,
		Layout:      composition.LayoutHorizontal5050,
	}
	hLayout := composition.NewLayoutStrategy(hCfg.Layout, hCfg.AspectRatio).Compute(hCfg)
	assert.True(t, hLayout.Horizontal)
	assert.Equal(t, 1280, hLayout.TotalWidth)
	assert.Equal(t, 720, hLayout.TotalHeight)
	assert.Equal(t, 640, hLayout.Presenter.Width)

	fc := composition.BuildSplitFilter(layout, false, "subtitles.ass")
	assert.Contains(t, fc, "vstack=inputs=2")
	assert.Contains(t, fc, "[stacked]ass=subtitles.ass[vout]")
}

func TestValidateFinalVideo(t *testing.T) {
	cfg := composition.DefaultExportConfig()
	ok := composition.ValidateFinalVideo(&media.VideoMetadata{
		Width:       1080,
		Height:      1920,
		DurationSec: 30.2,
		HasAudio:    true,
	}, 30.0, cfg, 102400)
	assert.True(t, ok.Valid)

	bad := composition.ValidateFinalVideo(&media.VideoMetadata{
		Width:       720,
		Height:      1280,
		DurationSec: 15.0,
		HasAudio:    false,
	}, 30.0, cfg, 102400)
	assert.False(t, bad.Valid)
	assert.Len(t, bad.Errors, 3)
}

func TestBuildDynamicFilter_MixedDisplayModes(t *testing.T) {
	cfg := composition.DefaultExportConfig()
	layout := composition.NewLayoutStrategy(cfg.Layout, cfg.AspectRatio).Compute(cfg)

	segs := []composition.SceneSegment{
		{StartSec: 0, EndSec: 4, DisplayMode: story.DisplayPresenterOnly},
		{StartSec: 4, EndSec: 8, DisplayMode: story.DisplaySplitScreen},
		{StartSec: 8, EndSec: 12, DisplayMode: story.DisplayFullAnimation},
		{StartSec: 12, EndSec: 16, DisplayMode: story.DisplayPictureInPicture},
	}

	fc, usesAnim := composition.BuildDynamicFilter(layout, segs, false, 30, 18.0, "subtitles.ass")
	assert.True(t, usesAnim)
	assert.Contains(t, fc, "[0:v]split=3")
	assert.Contains(t, fc, "[1:v]split=3")
	assert.Contains(t, fc, "vstack=inputs=2:shortest=1")
	assert.Contains(t, fc, "overlay=W-w-32:H-h-160:shortest=1")
	assert.Contains(t, fc, "concat=n=4:v=1:a=0[composed]")
	assert.Contains(t, fc, "[composed]ass=subtitles.ass[vout]")
	assert.Contains(t, fc, "end=18.000")

	// All presenter_only should not reference animation stream [1:v].
	presOnly, usesAnim2 := composition.BuildDynamicFilter(layout, []composition.SceneSegment{
		{StartSec: 0, EndSec: 5, DisplayMode: story.DisplayPresenterOnly},
		{StartSec: 5, EndSec: 10, DisplayMode: story.DisplayPresenterOnly},
	}, false, 30, 10.0, "")
	assert.False(t, usesAnim2)
	assert.NotContains(t, presOnly, "[1:v]")
	assert.Contains(t, presOnly, "[vout]")
}
