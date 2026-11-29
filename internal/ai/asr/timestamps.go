package asr

import "strings"

const (
	pauseThresholdSec = 0.65
	maxWordsPerSeg    = 8
)

// NormalizeWordTimestamps ensures non-negative, monotonic, non-overlapping word timings.
func NormalizeWordTimestamps(words []Word) {
	var prevEnd float64
	for i := range words {
		if words[i].Start < 0 {
			words[i].Start = 0
		}
		if words[i].Start < prevEnd {
			words[i].Start = prevEnd
		}
		if words[i].End < words[i].Start {
			words[i].End = words[i].Start + 0.05
		}
		prevEnd = words[i].End
	}
}

// GroupWordsIntoSentences groups word-level timestamps into readable sentences
// based on punctuation, speech pauses, and a maximum word cap.
func GroupWordsIntoSentences(words []Word) []Segment {
	if len(words) == 0 {
		return nil
	}

	var segments []Segment
	var curWords []Word
	var sb strings.Builder

	flush := func() {
		if len(curWords) == 0 {
			return
		}
		segments = append(segments, Segment{
			Text:  strings.TrimSpace(sb.String()),
			Start: curWords[0].Start,
			End:   curWords[len(curWords)-1].End,
			Words: curWords,
		})
		curWords = nil
		sb.Reset()
	}

	for i, w := range words {
		if len(curWords) > 0 {
			prev := curWords[len(curWords)-1]
			if w.Start-prev.End >= pauseThresholdSec || len(curWords) >= maxWordsPerSeg {
				flush()
			}
		}

		if sb.Len() > 0 {
			sb.WriteByte(' ')
		}
		sb.WriteString(w.Text)
		curWords = append(curWords, w)

		if endsSentence(w.Text) || i == len(words)-1 {
			flush()
		}
	}

	return segments
}

// SyncSegmentWords updates seg.Words to match seg.Text and [seg.Start, seg.End].
// If word count and bounds match, existing word-level timestamps are preserved;
// otherwise word timings are distributed proportionally across [seg.Start, seg.End].
func SyncSegmentWords(seg *Segment) {
	if seg == nil {
		return
	}
	if seg.Start < 0 {
		seg.Start = 0
	}
	if seg.End <= seg.Start {
		seg.End = seg.Start + 0.5
	}
	fields := strings.Fields(strings.TrimSpace(seg.Text))
	if len(fields) == 0 {
		seg.Words = nil
		return
	}
	seg.Text = strings.Join(fields, " ")

	// Preserve exact Whisper word timings when word count and segment bounds are unchanged.
	if len(seg.Words) == len(fields) &&
		seg.Words[0].Start >= seg.Start-0.05 &&
		seg.Words[len(seg.Words)-1].End <= seg.End+0.05 {
		for i, f := range fields {
			seg.Words[i].Text = f
		}
		NormalizeWordTimestamps(seg.Words)
		return
	}

	// Redistribute word timings proportionally by character length across [seg.Start, seg.End].
	totalChars := 0
	for _, f := range fields {
		totalChars += len([]rune(f))
	}
	if totalChars == 0 {
		totalChars = len(fields)
	}
	totalDur := seg.End - seg.Start
	cursor := seg.Start
	out := make([]Word, len(fields))
	for i, f := range fields {
		frac := float64(len([]rune(f))) / float64(totalChars)
		wEnd := cursor + totalDur*frac
		if i == len(fields)-1 || wEnd > seg.End {
			wEnd = seg.End
		}
		if wEnd <= cursor {
			wEnd = cursor + 0.04
		}
		out[i] = Word{Text: f, Start: cursor, End: wEnd}
		cursor = wEnd
	}
	seg.Words = out
}

// RebuildTranscriptFromSegments recalculates full text and syncs word timings from edited segments.
func RebuildTranscriptFromSegments(resp *TranscribeResponse) {
	if resp == nil {
		return
	}
	var full strings.Builder
	var prevEnd float64
	for i := range resp.Segments {
		seg := &resp.Segments[i]
		if seg.Start < prevEnd {
			seg.Start = prevEnd
		}
		if seg.End <= seg.Start {
			seg.End = seg.Start + 0.5
		}
		if len(seg.Words) > 0 {
			NormalizeWordTimestamps(seg.Words)
			var segText strings.Builder
			for j, w := range seg.Words {
				if j > 0 {
					segText.WriteByte(' ')
				}
				segText.WriteString(strings.TrimSpace(w.Text))
			}
			seg.Text = segText.String()
			seg.Start = seg.Words[0].Start
			seg.End = seg.Words[len(seg.Words)-1].End
		} else {
			SyncSegmentWords(seg)
		}
		prevEnd = seg.End
		if strings.TrimSpace(seg.Text) != "" {
			if full.Len() > 0 {
				full.WriteByte(' ')
			}
			full.WriteString(strings.TrimSpace(seg.Text))
		}
	}
	resp.Text = full.String()
}

func endsSentence(word string) bool {
	trimmed := strings.TrimRight(word, "\"')]} ")
	if trimmed == "" {
		return false
	}
	last := trimmed[len(trimmed)-1]
	return last == '.' || last == '!' || last == '?'
}
