package story

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"reel/internal/ai/asr"
	"reel/internal/ai/llm"
)

// Director uses an LLM Strategy to understand the full story and generate a continuous storyboard.
type Director struct {
	llm llm.Strategy
}

// NewDirector creates a Story Director backed by the given LLM Strategy.
func NewDirector(provider llm.Strategy) (*Director, error) {
	if provider == nil {
		return nil, errors.New("llm provider is required")
	}
	return &Director{llm: provider}, nil
}

// DirectResult bundles the generated storyboard and aggregate token usage.
type DirectResult struct {
	Storyboard *Storyboard `json:"storyboard"`
	Provider   string      `json:"provider"`
	Model      string      `json:"model"`
	Usage      llm.Usage   `json:"usage"`
}

// AnalyzeStory extracts the Character Bible (with strict NER entity_type), locations, and story chronology.
func (d *Director) AnalyzeStory(ctx context.Context, transcript *asr.TranscribeResponse) (*StoryAnalysis, llm.Usage, string, error) {
	if transcript == nil || len(transcript.Segments) == 0 {
		return nil, llm.Usage{}, "", errors.New("cannot analyze empty transcript")
	}
	return d.analyzeStory(ctx, formatTimedTranscript(transcript))
}

// CutawayBeat represents a single sub-scene beat inside a user-selected cutaway range.
type CutawayBeat struct {
	Index          int     `json:"index"`
	StartSec       float64 `json:"start_sec"`
	EndSec         float64 `json:"end_sec"`
	Narration      string  `json:"narration"`
	UserPrompt     string  `json:"user_prompt,omitempty"`
	Description    string  `json:"description"`
	CameraMotion   string  `json:"camera_motion"`
	Transition     string  `json:"transition"`
	CharacterIDs   []string `json:"character_ids,omitempty"`
}

// DescribeCutawayBeats asks the LLM to generate distinct, progressive visual descriptions,
// camera motions, and transitions for each beat/subtitle inside manual cutaway ranges.
func (d *Director) DescribeCutawayBeats(ctx context.Context, analysis *StoryAnalysis, style VisualStyle, beats []CutawayBeat) ([]CutawayBeat, error) {
	if len(beats) == 0 {
		return beats, nil
	}
	analysisJSON, _ := json.Marshal(analysis)
	beatsJSON, _ := json.Marshal(beats)

	sysPrompt := fmt.Sprintf(`You are an AI Visual Storyboard Director for a %s animated video.
The user has selected timeline cutaway beats. For EACH beat, create a **unique, distinct visual illustration description** that matches that beat's narration (and honors user_prompt if provided) so every beat looks like a fresh animated shot!
Rules:
1. Keep every beat's exact index, start_sec, end_sec.
2. Make each beat visually DIFFERENT from the previous beat (different framing, action, pose, or angle).
3. Strictly respect each character's entity_type from the Character Bible (e.g., if Prince Dubey is a "monkey", always write "the monkey Prince Dubey").
4. Pick varied camera_motion (zoom_in, zoom_out, pan_left, pan_right, shake) and transition (fade, slideleft, wipeleft, zoomin).
Return ONLY valid JSON: {"beats": [{"index": 1, "description": "...", "camera_motion": "...", "transition": "...", "character_ids": ["char_1"]}]}`, style)

	userMsg := fmt.Sprintf("Story Analysis & Character Bible:\n%s\n\nCutaway Beats:\n%s", string(analysisJSON), string(beatsJSON))
	resp, err := d.llm.Generate(ctx, llm.GenerateRequest{
		Messages: []llm.Message{
			{Role: "system", Content: sysPrompt},
			{Role: "user", Content: userMsg},
		},
		Temperature: 0.75,
		JSONMode:    true,
	})
	if err != nil {
		return beats, err
	}

	var out struct {
		Beats []CutawayBeat `json:"beats"`
	}
	if err := json.Unmarshal([]byte(stripJSONFence(resp.Content)), &out); err != nil {
		return beats, err
	}
	byIdx := make(map[int]CutawayBeat, len(out.Beats))
	for _, b := range out.Beats {
		byIdx[b.Index] = b
	}
	for i := range beats {
		if updated, ok := byIdx[beats[i].Index]; ok {
			if strings.TrimSpace(updated.Description) != "" {
				beats[i].Description = strings.TrimSpace(updated.Description)
			}
			if strings.TrimSpace(updated.CameraMotion) != "" {
				beats[i].CameraMotion = strings.TrimSpace(updated.CameraMotion)
			}
			if strings.TrimSpace(updated.Transition) != "" {
				beats[i].Transition = strings.TrimSpace(updated.Transition)
			}
			if len(updated.CharacterIDs) > 0 {
				beats[i].CharacterIDs = updated.CharacterIDs
			}
		}
	}
	return beats, nil
}

// Direct runs full-story analysis followed by continuity-aware storyboard generation.
func (d *Director) Direct(ctx context.Context, transcript *asr.TranscribeResponse, style VisualStyle) (*DirectResult, error) {
	if transcript == nil || len(transcript.Segments) == 0 {
		return nil, errors.New("cannot direct storyboard from empty transcript")
	}
	if style == "" {
		style = Style2DCartoon
	}

	formattedTranscript := formatTimedTranscript(transcript)

	analysis, u1, model1, err := d.analyzeStory(ctx, formattedTranscript)
	if err != nil {
		return nil, fmt.Errorf("story analysis: %w", err)
	}

	scenes, u2, model2, err := d.generateStoryboard(ctx, formattedTranscript, analysis, style, "")
	if err != nil {
		return nil, fmt.Errorf("storyboard generation: %w", err)
	}

	totalUsage := llm.Usage{
		PromptTokens:     u1.PromptTokens + u2.PromptTokens,
		CompletionTokens: u1.CompletionTokens + u2.CompletionTokens,
		TotalTokens:      u1.TotalTokens + u2.TotalTokens,
	}

	// LangGraph-style Evaluator-Optimizer loop: Critic evaluates draft for NER grounding,
	// display_mode variety, cost efficiency (presenter_only), and creativity; refines once if needed.
	eval, uEval, evalErr := d.evaluateStoryboard(ctx, formattedTranscript, analysis, scenes)
	totalUsage.PromptTokens += uEval.PromptTokens
	totalUsage.CompletionTokens += uEval.CompletionTokens
	totalUsage.TotalTokens += uEval.TotalTokens

	if evalErr == nil && !eval.Approved && eval.Score < 8 && strings.TrimSpace(eval.Critique) != "" {
		refined, uRef, modelRef, refErr := d.generateStoryboard(ctx, formattedTranscript, analysis, style, eval.Critique)
		totalUsage.PromptTokens += uRef.PromptTokens
		totalUsage.CompletionTokens += uRef.CompletionTokens
		totalUsage.TotalTokens += uRef.TotalTokens
		if refErr == nil && len(refined) > 0 {
			scenes = refined
			if modelRef != "" {
				model2 = modelRef
			}
		}
	}

	sb := &Storyboard{
		Style:          style,
		Analysis:       *analysis,
		CharacterBible: analysis.Characters,
		Scenes:         scenes,
	}

	usedModel := model2
	if usedModel == "" {
		usedModel = model1
	}

	return &DirectResult{
		Storyboard: sb,
		Provider:   d.llm.Name(),
		Model:      usedModel,
		Usage:      totalUsage,
	}, nil
}

func (d *Director) analyzeStory(ctx context.Context, timedTranscript string) (*StoryAnalysis, llm.Usage, string, error) {
	sysPrompt := `You are an expert story analyst, Named Entity Recognition (NER) specialist, and animation director.
Read the ENTIRE timed transcript first (which may be in English, Hindi, Hinglish, or other languages) to understand the complete story and every named character/entity before breaking it down.
CRITICAL NER & VISUAL GROUNDING RULES:
1. Strictly link every character name to what the story says they actually ARE (species, role, or object). For example, if the transcript says "a monkey named Prince Dubey", Prince Dubey's entity_type MUST be "monkey" (NOT a human prince/boy).
2. Always populate "entity_type" with the concrete visual noun (e.g. "monkey", "lion", "human boy", "robot").
3. Always begin "physical_appearance" with the entity_type and concrete visual traits (e.g. "Small brown monkey with long tail", "Large golden lion with thick mane"). Never omit the species/entity_type.
4. Return ONLY valid JSON matching this schema:
{
  "title": "string",
  "summary": "string",
  "tone": "string",
  "characters": [
    {
      "id": "char_1",
      "name": "string",
      "entity_type": "string",
      "physical_appearance": "string",
      "face_and_hairstyle": "string",
      "clothing": "string",
      "body_proportions": "string",
      "colors": ["string"],
      "distinguishing_features": "string"
    }
  ],
  "locations": ["string"],
  "key_objects": ["string"],
  "chronological_events": ["string"],
  "relationships": ["string"]
}`

	resp, err := d.llm.Generate(ctx, llm.GenerateRequest{
		Messages: []llm.Message{
			{Role: "system", Content: sysPrompt},
			{Role: "user", Content: "Timed Transcript:\n" + timedTranscript},
		},
		Temperature: 0.2,
		JSONMode:    true,
	})
	if err != nil {
		return nil, llm.Usage{}, "", err
	}

	var analysis StoryAnalysis
	if err := json.Unmarshal([]byte(stripJSONFence(resp.Content)), &analysis); err != nil {
		return nil, resp.Usage, resp.Model, fmt.Errorf("parse story analysis json: %w", err)
	}
	return &analysis, resp.Usage, resp.Model, nil
}

func (d *Director) generateStoryboard(ctx context.Context, timedTranscript string, analysis *StoryAnalysis, style VisualStyle, critiqueFeedback string) ([]Scene, llm.Usage, string, error) {
	analysisJSON, err := json.Marshal(analysis)
	if err != nil {
		return nil, llm.Usage{}, "", err
	}

	sysPrompt := fmt.Sprintf(`You are an elite Viral Short-Form Video Editor & AI Creative Director for a %s storytelling reel.

CORE EDITING PHILOSOPHY (READ THIS FIRST):
The viewer is watching a REAL HUMAN PRESENTER talking to the camera with animated subtitles.
Your job is NOT to cover the whole video with AI drawings!
Instead, think like a top YouTube/Reels editor:
- BASELINE = "presenter_only" (raw presenter video + subtitles). Keep the human on screen whenever they are hooking the viewer, speaking directly to camera, pausing, reacting, or delivering a conversational line.
- ANIMATION CUTAWAYS = Bring in animation ONLY when the situation/story calls for a visual punch! When the speaker describes a vivid action, character, funny moment, metaphor, or scene, cut into animation in between, then cut back to the presenter.

DISPLAY MODE DECISION GUIDE:
1. "presenter_only" (DEFAULT BASELINE — aim for ~40-60%% of scenes):
   - Opening hook / greeting / direct-to-camera address
   - Conversational setup, rhetorical questions, personal reactions, punchlines
   - Any moment where seeing the real speaker's face & expressions is stronger than an illustration
2. "full_animation" (DRAMATIC CUTAWAY):
   - Peak story action, funny character moments, dramatic reveals, or vivid metaphors
   - Hides the presenter briefly so the animated scene hits full-screen while voiceover continues
3. "split_screen" (STORYTELLING COMBO):
   - Active narration where both the presenter's storytelling energy AND the visual scene add value together
4. "picture_in_picture" (VISUAL FOCUS + REACTION):
   - Rich environment/action full-screen with the presenter reacting in a small corner overlay

EXAMPLE RHYTHM (vary it naturally to fit the actual transcript):
- Scene 1 (0-3s, hook): "presenter_only"
- Scene 2 (3-8s, story action): "split_screen" or "full_animation"
- Scene 3 (8-12s, climax/funny visual): "full_animation"
- Scene 4 (12-16s, speaker's reaction/moral): "presenter_only"

MOTION & TRANSITIONS:
- Choose dynamic "camera_motion": zoom_in, zoom_out, pan_left, pan_right, pan_up, pan_down, shake, static.
- Choose expressive "transition": cut, fade, dissolve, wipeleft, slideleft, zoomin.

CONTINUITY & STRICT NER GROUNDING RULES:
1. Cover the ENTIRE transcript chronologically with no gaps or overlaps (start at 0.0, end at the transcript end).
2. DYNAMIC MULTI-SCREEN PACING: Never stretch a single animated image across multiple sentences or long spans! Whenever an animated cutaway ('split_screen', 'full_animation', 'picture_in_picture') spans more than ~3.5 seconds or multiple subtitle lines, split it into **separate sequential scenes (1 scene per 2-4s beat / subtitle line)** with distinct compositions, angles, and camera motions so the visuals constantly evolve with the story.
3. Choose "visual_type" from: character_animation, environment_illustration, object_animation, animated_diagram, chart_infographic, kinetic_typography, visual_metaphor, static_motion.
3. Maintain narrative continuity in continuity_state (object_ownership, character_positions, completed_actions).
4. Reference characters ONLY by their IDs from the Character Bible. In every scene's description and actions ALWAYS state each character's entity_type (e.g., "the monkey Prince Dubey", "the lion Vaisez") — NEVER use a proper name alone without its species/entity_type.
5. Return ONLY valid JSON: {"scenes": [ ... ]} where each scene has:
   scene_id, index (1-based), start_sec, end_sec, transcript_text, visual_type, display_mode, description, location, character_ids, objects, actions, camera_motion, transition, continuity_state.`, style)

	userMsg := fmt.Sprintf("Story Analysis:\n%s\n\nTimed Transcript:\n%s", string(analysisJSON), timedTranscript)
	if strings.TrimSpace(critiqueFeedback) != "" {
		userMsg += "\n\nCRITIC FEEDBACK TO FIX IN THIS REVISION:\n" + critiqueFeedback
	}

	resp, err := d.llm.Generate(ctx, llm.GenerateRequest{
		Messages: []llm.Message{
			{Role: "system", Content: sysPrompt},
			{Role: "user", Content: userMsg},
		},
		Temperature: 0.75,
		JSONMode:    true,
	})
	if err != nil {
		return nil, llm.Usage{}, "", err
	}

	var wrapper struct {
		Scenes []Scene `json:"scenes"`
	}
	if err := json.Unmarshal([]byte(stripJSONFence(resp.Content)), &wrapper); err != nil {
		return nil, resp.Usage, resp.Model, fmt.Errorf("parse storyboard json: %w", err)
	}
	for i := range wrapper.Scenes {
		wrapper.Scenes[i].DisplayMode = NormalizeDisplayMode(DisplayMode(strings.ToLower(strings.TrimSpace(string(wrapper.Scenes[i].DisplayMode)))))
	}
	return wrapper.Scenes, resp.Usage, resp.Model, nil
}

type storyboardEval struct {
	Approved bool     `json:"approved"`
	Score    int      `json:"score"`
	Critique string   `json:"critique"`
	Issues   []string `json:"issues"`
}

func (d *Director) evaluateStoryboard(ctx context.Context, timedTranscript string, analysis *StoryAnalysis, scenes []Scene) (storyboardEval, llm.Usage, error) {
	analysisJSON, _ := json.Marshal(analysis)
	scenesJSON, _ := json.Marshal(scenes)

	sysPrompt := `You are a Senior Short-Form Video Editor & Storyboard Critic.
Evaluate the generated scenes against the Character Bible and Timed Transcript on 4 strict criteria:
1. Raw-Video-First Pacing (CRITICAL): Does the edit treat "presenter_only" (raw presenter + subtitles) as the baseline and trigger animation cutaways ("full_animation", "split_screen", "picture_in_picture") ONLY when the story/situation calls for a visual punch? Reject if every scene is animation or if conversational hooks aren't "presenter_only".
2. NER Grounding: Does every scene description/action explicitly match each character's entity_type (e.g., if a character is a "monkey", never imply they are a human)?
3. Creativity: Are animation cutaways vivid, specific, and paired with strong camera_motion and transitions?
4. Timeline Coverage: Are timestamps chronological, non-overlapping, and covering the full transcript?

Return ONLY valid JSON:
{
  "approved": true/false,
  "score": 1-10,
  "critique": "concise actionable instructions if score < 8, otherwise empty",
  "issues": ["issue 1"]
}`

	userMsg := fmt.Sprintf("Character Bible & Analysis:\n%s\n\nTimed Transcript:\n%s\n\nDraft Scenes:\n%s",
		string(analysisJSON), timedTranscript, string(scenesJSON))

	resp, err := d.llm.Generate(ctx, llm.GenerateRequest{
		Messages: []llm.Message{
			{Role: "system", Content: sysPrompt},
			{Role: "user", Content: userMsg},
		},
		Temperature: 0.1,
		JSONMode:    true,
	})
	if err != nil {
		return storyboardEval{Approved: true, Score: 8}, llm.Usage{}, err
	}

	var eval storyboardEval
	if err := json.Unmarshal([]byte(stripJSONFence(resp.Content)), &eval); err != nil {
		return storyboardEval{Approved: true, Score: 8}, resp.Usage, err
	}
	// If mock/provider omitted score entirely, default to approved so we don't loop needlessly.
	if eval.Score == 0 && !eval.Approved && strings.TrimSpace(eval.Critique) == "" {
		eval.Approved = true
	}
	return eval, resp.Usage, nil
}

func formatTimedTranscript(t *asr.TranscribeResponse) string {
	var sb strings.Builder
	for _, seg := range t.Segments {
		fmt.Fprintf(&sb, "[%.2fs - %.2fs] %s\n", seg.Start, seg.End, seg.Text)
	}
	return sb.String()
}

func stripJSONFence(s string) string {
	s = strings.TrimSpace(s)
	if strings.HasPrefix(s, "```") {
		if idx := strings.Index(s, "\n"); idx != -1 {
			s = s[idx+1:]
		}
		if idx := strings.LastIndex(s, "```"); idx != -1 {
			s = s[:idx]
		}
	}
	return strings.TrimSpace(s)
}
