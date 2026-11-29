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

	scenes, u2, model2, err := d.generateStoryboard(ctx, formattedTranscript, analysis, style)
	if err != nil {
		return nil, fmt.Errorf("storyboard generation: %w", err)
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
		Usage: llm.Usage{
			PromptTokens:     u1.PromptTokens + u2.PromptTokens,
			CompletionTokens: u1.CompletionTokens + u2.CompletionTokens,
			TotalTokens:      u1.TotalTokens + u2.TotalTokens,
		},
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

func (d *Director) generateStoryboard(ctx context.Context, timedTranscript string, analysis *StoryAnalysis, style VisualStyle) ([]Scene, llm.Usage, string, error) {
	analysisJSON, err := json.Marshal(analysis)
	if err != nil {
		return nil, llm.Usage{}, "", err
	}

	sysPrompt := fmt.Sprintf(`You are an elite AI Creative Director and Short-Form Video Editor for a %s storytelling video.
Your job is NOT just to illustrate every second blindly — you are the BRAIN deciding *when* the viewer should see the presenter, *when* to bring in split-screen animation, *when* to go full-screen animation for maximum immersion, and *when* to use picture-in-picture.

Using the Story Analysis (Character Bible, locations, objects) and the Timed Transcript, divide the narration into punchy, well-paced visual scenes.

CREATIVE DIRECTION & DISPLAY MODE RULES (CRITICAL):
For every scene, choose the most engaging "display_mode" from:
- "presenter_only": Show ONLY the human presenter full-screen (no animation). Use this for personal hooks, direct-to-camera remarks, rhetorical questions, comedic pauses, or moments where the speaker's facial expression carries the moment better than an illustration.
- "split_screen": Show presenter AND animation together. Use this when the speaker is actively narrating story events or explaining something where seeing both the storyteller and the visual scene boosts engagement.
- "full_animation": Cut to FULL-SCREEN AI animation (hiding the presenter while keeping their voiceover). Use this for dramatic reveals, peak action, vivid world-building, emotional beats, or visual metaphors where full immersion hits hardest.
- "picture_in_picture": Full-screen AI animation with the presenter in a small corner overlay. Use this for visually dense scenes or commentary over action where the visual needs room to breathe.

PACING & VARIETY:
- DO NOT use the same display_mode for every scene! Vary display_mode across the video like a skilled human editor to create rhythm, surprise, and high viewer retention.
- Only show animation (split_screen, full_animation, picture_in_picture) when a visual actually enhances the narration; use presenter_only when it's better to stay on the speaker.
- Choose dynamic "camera_motion" from: zoom_in, zoom_out, pan_left, pan_right, pan_up, pan_down, shake, static.
- Choose expressive "transition" from: cut, fade, dissolve, wipeleft, slideleft, zoomin.

CONTINUITY & NER GROUNDING RULES:
1. Cover the transcript chronologically with no negative or overlapping timestamps (start from 0.0 and cover up to the end of the transcript).
2. Choose the best visual_type for each scene from: character_animation, environment_illustration, object_animation, animated_diagram, chart_infographic, kinetic_typography, visual_metaphor, static_motion.
3. Maintain narrative continuity in continuity_state (if a character picks up an object in scene 1, keep it in object_ownership in scene 2 unless put down).
4. Reference characters ONLY by their IDs from the Character Bible, and in every scene's description and actions ALWAYS state each character's entity_type (e.g., "the monkey Prince Dubey", "the lion Vaisez") — never use a proper name alone without its species/entity_type.
5. Return ONLY valid JSON: {"scenes": [ ... ]} where each scene has:
   scene_id, index (1-based), start_sec, end_sec, transcript_text, visual_type, display_mode, description, location, character_ids, objects, actions, camera_motion, transition, continuity_state.`, style)

	userMsg := fmt.Sprintf("Story Analysis:\n%s\n\nTimed Transcript:\n%s", string(analysisJSON), timedTranscript)

	resp, err := d.llm.Generate(ctx, llm.GenerateRequest{
		Messages: []llm.Message{
			{Role: "system", Content: sysPrompt},
			{Role: "user", Content: userMsg},
		},
		Temperature: 0.65,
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
