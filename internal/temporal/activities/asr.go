package activities

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"go.temporal.io/sdk/temporal"
	"reel/internal/ai/asr"
	"reel/internal/ai/llm"
	"reel/internal/storage"
)

// ASRActivities implements Temporal activities for speech-to-text transcription.
type ASRActivities struct {
	Storage storage.Strategy
	ASR     asr.Strategy
	LLM     llm.Strategy
}

// TranscribeInput identifies the extracted audio to transcribe.
type TranscribeInput struct {
	JobID          string   `json:"job_id"`
	AudioKey       string   `json:"audio_key"`
	Language       string   `json:"language,omitempty"`
	OutputLanguage string   `json:"output_language,omitempty"` // "auto" | "hinglish" | "en" | "hi"
	Keywords       []string `json:"keywords,omitempty"`
}

// TranscribeOutput holds the stored transcript key and quality summary.
type TranscribeOutput struct {
	TranscriptKey string            `json:"transcript_key"`
	Language      string            `json:"language"`
	SegmentCount  int               `json:"segment_count"`
	Quality       asr.QualityReport `json:"quality"`
}

// StoredTranscript is the JSON artifact saved to temporary storage.
type StoredTranscript struct {
	Transcript *asr.TranscribeResponse `json:"transcript"`
	Quality    asr.QualityReport       `json:"quality"`
}

// TranscribeAudio streams audio from storage to the configured ASR provider and saves transcript.json.
func (a *ASRActivities) TranscribeAudio(ctx context.Context, input TranscribeInput) (*TranscribeOutput, error) {
	if a.ASR == nil {
		return nil, temporal.NewNonRetryableApplicationError("asr provider not configured", "ConfigError", nil)
	}

	rc, err := a.Storage.Get(ctx, input.AudioKey)
	if err != nil {
		return nil, fmt.Errorf("get audio %s: %w", input.AudioKey, err)
	}
	defer rc.Close()

	var sttPrompt string
	if len(input.Keywords) > 0 {
		sttPrompt = "Proper names and keywords: " + strings.Join(input.Keywords, ", ")
	}

	asrLang := strings.TrimSpace(input.Language)
	if asrLang == "" && (input.OutputLanguage == "en" || input.OutputLanguage == "hi") {
		asrLang = input.OutputLanguage
	}
	if strings.EqualFold(asrLang, "auto") || strings.EqualFold(asrLang, "hinglish") {
		asrLang = "" // auto-detect spoken language from audio
	}

	resp, err := a.ASR.Transcribe(ctx, asr.TranscribeRequest{
		Audio:    rc,
		Filename: "audio.wav",
		Language: asrLang,
		Prompt:   sttPrompt,
	})
	if err != nil {
		return nil, fmt.Errorf("asr transcribe: %w", err)
	}

	if a.LLM != nil && len(resp.Segments) > 0 {
		a.refineTranscriptWithLLM(ctx, resp, input.Keywords, input.OutputLanguage)
	}

	quality := asr.ValidateTranscript(resp)
	doc := StoredTranscript{
		Transcript: resp,
		Quality:    quality,
	}

	payload, err := json.Marshal(doc)
	if err != nil {
		return nil, fmt.Errorf("marshal transcript: %w", err)
	}

	transcriptKey := fmt.Sprintf("jobs/%s/transcript.json", input.JobID)
	if err := a.Storage.Put(ctx, transcriptKey, bytes.NewReader(payload), int64(len(payload)), "application/json"); err != nil {
		return nil, fmt.Errorf("store transcript: %w", err)
	}

	return &TranscribeOutput{
		TranscriptKey: transcriptKey,
		Language:      resp.Language,
		SegmentCount:  len(resp.Segments),
		Quality:       quality,
	}, nil
}

// refineTranscriptWithLLM acts as a cheap Transcript Critic to fix phonetic ASR errors
// (especially Hindi/Hinglish proper names) and optionally convert to Hinglish (Romanized).
func (a *ASRActivities) refineTranscriptWithLLM(ctx context.Context, resp *asr.TranscribeResponse, keywords []string, outputLang string) {
	type segInput struct {
		Index int    `json:"index"`
		Text  string `json:"text"`
	}
	inSegs := make([]segInput, len(resp.Segments))
	for i, s := range resp.Segments {
		inSegs[i] = segInput{Index: i, Text: s.Text}
	}
	segsJSON, err := json.Marshal(inSegs)
	if err != nil {
		return
	}

	kwLine := "None provided"
	if len(keywords) > 0 {
		kwLine = strings.Join(keywords, ", ")
	}

	langRule := "Keep the exact same auto-detected language and script."
	switch strings.ToLower(strings.TrimSpace(outputLang)) {
	case "hinglish":
		langRule = "Convert all Hindi/Devanagari words into natural, casual Hinglish using Roman/Latin script (e.g., 'ek jungle mein ek sher rehta tha'), keeping English words as-is."
	case "en":
		langRule = "Output clean English text."
	case "hi":
		langRule = "Output Hindi in Devanagari script (preserving English proper names from Keywords if requested)."
	}

	sysPrompt := fmt.Sprintf(`You are a Speech-to-Text Transcript Critic for English, Hindi, and Hinglish narration.
1. Fix obvious phonetic mishearings (especially proper names matching the provided Keywords).
2. %s
3. Keep the EXACT same number of segments and meaning. Do NOT merge, split, or add segments.
Return ONLY valid JSON: {"segments": [{"index": 0, "text": "corrected text"}]}`, langRule)

	userMsg := fmt.Sprintf("Keywords / Proper Names: %s\nLanguage: %s\nSegments:\n%s", kwLine, resp.Language, string(segsJSON))

	llmResp, err := a.LLM.Generate(ctx, llm.GenerateRequest{
		Messages: []llm.Message{
			{Role: "system", Content: sysPrompt},
			{Role: "user", Content: userMsg},
		},
		Temperature: 0.1,
		JSONMode:    true,
	})
	if err != nil {
		return
	}

	var out struct {
		Segments []segInput `json:"segments"`
	}
	raw := strings.TrimSpace(llmResp.Content)
	if strings.HasPrefix(raw, "```") {
		if idx := strings.Index(raw, "\n"); idx != -1 {
			raw = raw[idx+1:]
		}
		if idx := strings.LastIndex(raw, "```"); idx != -1 {
			raw = raw[:idx]
		}
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(raw)), &out); err != nil {
		return
	}

	var fullText strings.Builder
	for _, s := range out.Segments {
		if s.Index >= 0 && s.Index < len(resp.Segments) && strings.TrimSpace(s.Text) != "" {
			resp.Segments[s.Index].Text = strings.TrimSpace(s.Text)
			asr.SyncSegmentWords(&resp.Segments[s.Index])
		}
	}
	for i, s := range resp.Segments {
		if i > 0 {
			fullText.WriteByte(' ')
		}
		fullText.WriteString(strings.TrimSpace(s.Text))
	}
	if fullText.Len() > 0 {
		resp.Text = fullText.String()
	}
}
