package composition

import (
	"fmt"
	"strings"

	"reel/internal/story"
)

// PanelRect describes a panel's dimensions and position in the final frame.
type PanelRect struct {
	Width  int
	Height int
}

// SplitLayout holds computed dimensions for both panels and stack direction.
type SplitLayout struct {
	TotalWidth  int
	TotalHeight int
	Horizontal  bool // true = hstack, false = vstack
	Presenter   PanelRect
	Animation   PanelRect
}

// LayoutStrategy computes panel geometry for a given ExportConfig (REQ-045).
type LayoutStrategy interface {
	Name() string
	Compute(cfg ExportConfig) SplitLayout
}

type splitLayoutStrategy struct {
	name           string
	horizontal     bool
	presenterRatio float64
}

// NewLayoutStrategy returns the appropriate SplitScreenLayoutStrategy.
func NewLayoutStrategy(mode LayoutMode, ar AspectRatio) LayoutStrategy {
	switch mode {
	case LayoutVertical4060:
		return splitLayoutStrategy{name: string(mode), horizontal: false, presenterRatio: 0.4}
	case LayoutHorizontal5050:
		return splitLayoutStrategy{name: string(mode), horizontal: true, presenterRatio: 0.5}
	case LayoutHorizontal4060:
		return splitLayoutStrategy{name: string(mode), horizontal: true, presenterRatio: 0.4}
	case LayoutVertical5050:
		return splitLayoutStrategy{name: string(mode), horizontal: false, presenterRatio: 0.5}
	default:
		// Auto-pick horizontal for 16:9, vertical for 9:16 and 1:1.
		return splitLayoutStrategy{name: "auto", horizontal: ar == Aspect16x9, presenterRatio: 0.5}
	}
}

func (s splitLayoutStrategy) Name() string { return s.name }

func (s splitLayoutStrategy) Compute(cfg ExportConfig) SplitLayout {
	w, h := TargetDimensions(cfg.AspectRatio, cfg.Quality)
	if s.horizontal {
		pw := even(int(float64(w) * s.presenterRatio))
		aw := w - pw
		return SplitLayout{
			TotalWidth:  w,
			TotalHeight: h,
			Horizontal:  true,
			Presenter:   PanelRect{Width: pw, Height: h},
			Animation:   PanelRect{Width: aw, Height: h},
		}
	}

	ph := even(int(float64(h) * s.presenterRatio))
	ah := h - ph
	return SplitLayout{
		TotalWidth:  w,
		TotalHeight: h,
		Horizontal:  false,
		Presenter:   PanelRect{Width: w, Height: ph},
		Animation:   PanelRect{Width: w, Height: ah},
	}
}

// BuildSplitFilter constructs the FFmpeg filter_complex string to smart-reframe
// presenter [0:v] and animation [1:v], stack them, and optionally burn ASS subtitles.
func BuildSplitFilter(layout SplitLayout, presenterFirst bool, assFilename string) string {
	presFilter := fmt.Sprintf("[0:v]scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d,setsar=1[pres]",
		layout.Presenter.Width, layout.Presenter.Height, layout.Presenter.Width, layout.Presenter.Height)
	animFilter := fmt.Sprintf("[1:v]scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d,setsar=1[anim]",
		layout.Animation.Width, layout.Animation.Height, layout.Animation.Width, layout.Animation.Height)

	first, second := "[anim]", "[pres]"
	if presenterFirst {
		first, second = "[pres]", "[anim]"
	}

	stackOp := "vstack=inputs=2"
	if layout.Horizontal {
		stackOp = "hstack=inputs=2"
	}

	if assFilename != "" {
		return fmt.Sprintf("%s;%s;%s%s%s[stacked];[stacked]ass=%s[vout]",
			presFilter, animFilter, first, second, stackOp, assFilename)
	}
	return fmt.Sprintf("%s;%s;%s%s%s[vout]",
		presFilter, animFilter, first, second, stackOp)
}

// NormalizeSegments cleans up scene timing gaps/overlaps and merges consecutive segments
// with the same DisplayMode to keep the FFmpeg filtergraph minimal.
func NormalizeSegments(segments []SceneSegment, totalDuration float64) []SceneSegment {
	if len(segments) == 0 {
		return nil
	}
	cleaned := make([]SceneSegment, 0, len(segments))
	for _, s := range segments {
		s.DisplayMode = story.NormalizeDisplayMode(s.DisplayMode)
		if len(cleaned) == 0 {
			s.StartSec = 0
			if s.EndSec <= 0 {
				s.EndSec = 1.0
			}
			cleaned = append(cleaned, s)
			continue
		}
		prev := &cleaned[len(cleaned)-1]
		s.StartSec = prev.EndSec
		if s.EndSec <= s.StartSec {
			s.EndSec = s.StartSec + 1.0
		}
		if prev.DisplayMode == s.DisplayMode {
			prev.EndSec = s.EndSec
		} else {
			cleaned = append(cleaned, s)
		}
	}
	if totalDuration > 0 && cleaned[len(cleaned)-1].EndSec < totalDuration {
		cleaned[len(cleaned)-1].EndSec = totalDuration
	}
	return cleaned
}

// BuildDynamicFilter constructs an FFmpeg filter_complex that switches between
// presenter_only, split_screen, full_animation, and picture_in_picture per scene segment.
// Returns the filtergraph and whether stream [1:v] (animation) is referenced.
func BuildDynamicFilter(layout SplitLayout, segments []SceneSegment, presenterFirst bool, fps int, totalDuration float64, assFilename string) (string, bool) {
	segs := NormalizeSegments(segments, totalDuration)
	if len(segs) == 0 {
		return BuildSplitFilter(layout, presenterFirst, assFilename), true
	}
	if len(segs) == 1 && segs[0].DisplayMode == story.DisplaySplitScreen {
		return BuildSplitFilter(layout, presenterFirst, assFilename), true
	}

	if fps <= 0 {
		fps = 30
	}

	presCount, animCount := 0, 0
	for _, s := range segs {
		switch s.DisplayMode {
		case story.DisplayPresenterOnly:
			presCount++
		case story.DisplayFullAnimation:
			animCount++
		default:
			presCount++
			animCount++
		}
	}

	var parts []string
	presInputs := make([]string, 0, presCount)
	animInputs := make([]string, 0, animCount)

	if presCount > 1 {
		var sb strings.Builder
		fmt.Fprintf(&sb, "[0:v]split=%d", presCount)
		for i := 0; i < presCount; i++ {
			lbl := fmt.Sprintf("[pin%d]", i)
			presInputs = append(presInputs, lbl)
			sb.WriteString(lbl)
		}
		parts = append(parts, sb.String())
	} else if presCount == 1 {
		presInputs = append(presInputs, "[0:v]")
	}

	if animCount > 1 {
		var sb strings.Builder
		fmt.Fprintf(&sb, "[1:v]split=%d", animCount)
		for i := 0; i < animCount; i++ {
			lbl := fmt.Sprintf("[ain%d]", i)
			animInputs = append(animInputs, lbl)
			sb.WriteString(lbl)
		}
		parts = append(parts, sb.String())
	} else if animCount == 1 {
		animInputs = append(animInputs, "[1:v]")
	}

	w, h := layout.TotalWidth, layout.TotalHeight
	pipW, pipH := even(w*28/100), even(h*28/100)
	if pipW < 160 {
		pipW = 160
	}
	if pipH < 160 {
		pipH = 160
	}

	stackOp := "vstack=inputs=2:shortest=1"
	if layout.Horizontal {
		stackOp = "hstack=inputs=2:shortest=1"
	}

	pIdx, aIdx := 0, 0
	segLabels := make([]string, len(segs))
	xfadeDurs := make([]float64, len(segs))

	for i, s := range segs {
		segStart := s.StartSec
		if i > 0 {
			prevDur := segs[i-1].EndSec - segs[i-1].StartSec
			curDur := s.EndSec - s.StartSec
			tdur := 0.35
			if prevDur*0.3 < tdur {
				tdur = prevDur * 0.3
			}
			if curDur*0.3 < tdur {
				tdur = curDur * 0.3
			}
			if tdur >= 0.08 {
				xfadeDurs[i] = tdur
				segStart = s.StartSec - tdur
				if segStart < 0 {
					segStart = 0
				}
			}
		}

		outLbl := fmt.Sprintf("[seg%d]", i)
		if len(segs) == 1 {
			if assFilename != "" {
				outLbl = "[composed]"
			} else {
				outLbl = "[vout]"
			}
		}
		segLabels[i] = outLbl

		switch s.DisplayMode {
		case story.DisplayPresenterOnly:
			pIn := presInputs[pIdx]
			pIdx++
			parts = append(parts, fmt.Sprintf(
				"%strim=start=%.3f:end=%.3f,setpts=PTS-STARTPTS,scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d,fps=%d,format=yuv420p,setsar=1%s",
				pIn, segStart, s.EndSec, w, h, w, h, fps, outLbl,
			))

		case story.DisplayFullAnimation:
			aIn := animInputs[aIdx]
			aIdx++
			parts = append(parts, fmt.Sprintf(
				"%strim=start=%.3f:end=%.3f,setpts=PTS-STARTPTS,scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d,fps=%d,format=yuv420p,setsar=1%s",
				aIn, segStart, s.EndSec, w, h, w, h, fps, outLbl,
			))

		case story.DisplayPictureInPicture:
			aIn := animInputs[aIdx]
			aIdx++
			pIn := presInputs[pIdx]
			pIdx++
			bgLbl := fmt.Sprintf("[bg%d]", i)
			pipLbl := fmt.Sprintf("[pip%d]", i)
			parts = append(parts, fmt.Sprintf(
				"%strim=start=%.3f:end=%.3f,setpts=PTS-STARTPTS,scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d,setsar=1%s",
				aIn, segStart, s.EndSec, w, h, w, h, bgLbl,
			))
			parts = append(parts, fmt.Sprintf(
				"%strim=start=%.3f:end=%.3f,setpts=PTS-STARTPTS,scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d,setsar=1%s",
				pIn, segStart, s.EndSec, pipW, pipH, pipW, pipH, pipLbl,
			))
			parts = append(parts, fmt.Sprintf(
				"%s%soverlay=W-w-32:H-h-160:shortest=1,fps=%d,format=yuv420p,setsar=1%s",
				bgLbl, pipLbl, fps, outLbl,
			))

		default: // DisplaySplitScreen
			pIn := presInputs[pIdx]
			pIdx++
			aIn := animInputs[aIdx]
			aIdx++
			pLbl := fmt.Sprintf("[sp_p%d]", i)
			aLbl := fmt.Sprintf("[sp_a%d]", i)
			parts = append(parts, fmt.Sprintf(
				"%strim=start=%.3f:end=%.3f,setpts=PTS-STARTPTS,scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d,setsar=1%s",
				pIn, segStart, s.EndSec, layout.Presenter.Width, layout.Presenter.Height, layout.Presenter.Width, layout.Presenter.Height, pLbl,
			))
			parts = append(parts, fmt.Sprintf(
				"%strim=start=%.3f:end=%.3f,setpts=PTS-STARTPTS,scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d,setsar=1%s",
				aIn, segStart, s.EndSec, layout.Animation.Width, layout.Animation.Height, layout.Animation.Width, layout.Animation.Height, aLbl,
			))
			first, second := aLbl, pLbl
			if presenterFirst {
				first, second = pLbl, aLbl
			}
			parts = append(parts, fmt.Sprintf(
				"%s%s%s,fps=%d,format=yuv420p,setsar=1%s",
				first, second, stackOp, fps, outLbl,
			))
		}
	}

	if len(segs) > 1 {
		// Connect segments with smooth fade transitions instead of hard cuts while keeping exact audio sync.
		lastLbl := segLabels[0]
		cumDur := segs[0].EndSec - segs[0].StartSec
		for i := 1; i < len(segs); i++ {
			outLbl := fmt.Sprintf("[xf%d]", i)
			if i == len(segs)-1 {
				if assFilename != "" {
					outLbl = "[composed]"
				} else {
					outLbl = "[vout]"
				}
			}
			tdur := xfadeDurs[i]
			if tdur < 0.08 {
				tdur = 0.05
			}
			offset := cumDur - tdur
			if offset < 0 {
				offset = 0
			}
			parts = append(parts, fmt.Sprintf("%s%sxfade=transition=fade:duration=%.3f:offset=%.3f%s",
				lastLbl, segLabels[i], tdur, offset, outLbl))
			cumDur += segs[i].EndSec - segs[i].StartSec
			lastLbl = outLbl
		}
	}

	if assFilename != "" {
		parts = append(parts, fmt.Sprintf("[composed]ass=%s[vout]", assFilename))
	}

	return strings.Join(parts, ";"), animCount > 0
}

func even(n int) int {
	if n%2 != 0 {
		return n - 1
	}
	return n
}
